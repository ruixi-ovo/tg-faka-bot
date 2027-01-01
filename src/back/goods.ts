/**
 * 后台：商品。
 *
 * 商品页只放「这一件能改什么」，列表页只放跳转，任何长文本都走 flow.ts 的向导，
 * 这样按钮永远不会超过 64 字节，也不会把用户可见文案塞进回调数据里。
 */
import type { Ctx, FulfillMode, Good, PayMode } from "../model.ts";
import { flash, grid, line, rewrite, tap } from "../kernel/telegram.ts";
import { MODES, PAYS, MODE_ZH, PAY_ZH, create, destroy, every, flip, nudge, one, reorderPage, revise, stock } from "../trade/catalog.ts";
import { GROUP_HINT, probeGroup } from "../trade/fulfill.ts";
import { clearArm, arm, kv, pager, pnum, takeArm } from "./kit.ts";
import { define, start } from "./flow.ts";

const PER = 10;

export function createFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "good.new");
}

export async function list(ctx: Ctx, uid: number, page = 1): Promise<void> {
  const all = await every(ctx.db);
  const pages = Math.max(1, Math.ceil(all.length / PER));
  const at = Math.min(Math.max(1, page), pages);
  const slice = all.slice((at - 1) * PER, at * PER);
  const rows = grid(slice.map((g) => tap(`${g.state === "live" ? "🟢" : "⚫"} ${g.title.slice(0, 14)} ¥${g.price}`, `m.good.${g.id}`)), 2);
  rows.unshift(line(tap("➕ 新建商品", "m.new"), tap(`共 ${all.length} 件`, `m.goods.${at}`)));
  rows.push(...pager(at, pages, (p) => `m.goods.${p}`));
  rows.push(line(tap("🏠 控制台", "m.menu")));
  await rewrite(ctx, uid, `🛍 商品管理\n\n绿=在售，黑=下架。\n点一款进去改配置。`, rows);
}

export async function detail(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) {
    await rewrite(ctx, uid, "这件商品已经不存在了。", [line(tap("⬅️ 商品列表", "m.goods"))]);
    return;
  }
  const left = await stock(ctx.db, g);
  const head = `🛍 ${g.title}\n\n${kv([
    ["编号", `#${g.id}`],
    ["价格", `¥${g.price}`],
    ["交付", MODE_ZH[g.mode]],
    ["收款", PAY_ZH[g.pay]],
    ["状态", g.state === "live" ? "在售" : "已下架"],
    ["排序值", g.rank ?? "自动"],
    ["群 ID", g.group_id],
    ["卡池余量", left === null ? "" : `${left} 份`],
    ["固定卡密", g.fixed_card ? `${g.fixed_card.slice(0, 24)}…` : ""],
    ["封面", g.cover ? "已设置" : ""],
  ])}`;

  const rows = [
    line(tap("✏️ 名称", `m.ed.${g.id}.title`), tap("💲 价格", `m.ed.${g.id}.price`)),
    line(tap("📄 详情", `m.ed.${g.id}.detail`), tap("🖼 封面", `m.ed.${g.id}.cover`)),
    line(tap("🚚 交付方式", `m.mode.${g.id}`), tap("💳 收款方式", `m.pmode.${g.id}`)),
  ];
  if (g.mode === "group") rows.push(line(tap("👥 群 ID", `m.ed.${g.id}.group`), tap("🩺 群权限", `m.ping.${g.id}`)));
  if (g.mode === "fixed_card") rows.push(line(tap("🎫 固定卡密", `m.ed.${g.id}.fixed`)));
  if (g.mode === "card_pool") rows.push(line(tap("🎫 卡密池", `m.cards.${g.id}`)));
  if (g.pay !== "pay") rows.push(line(tap("🎟 兑换码", `m.vouchers.${g.id}`)));
  rows.push(line(tap("⬆️ 上移", `m.up.${g.id}`), tap("⬇️ 下移", `m.down.${g.id}`), tap(g.state === "live" ? "⚫ 下架" : "🟢 上架", `m.flip.${g.id}`)));
  rows.push(line(tap("🗑 删除商品", `m.del.${g.id}`), tap("⬅️ 列表", `m.goods`)));
  rows.push(line(tap("🏪 用户视角", `f.good.${g.id}`)));
  await rewrite(ctx, uid, head, rows);
  if (g.mode === "group" && !g.group_id) await rewrite(ctx, uid, "提示：这件商品选的是自动拉群，但还没填群 ID，付款后会发不出链接。", rows);
}

/** 交付方式三选。 */
export async function modes(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) return detail(ctx, uid, gid);
  await rewrite(
    ctx,
    uid,
    `「${g.title}」当前交付方式：${MODE_ZH[g.mode]}\n\n· 自动拉群：付款后发一次性入群链接\n· 固定卡密：所有订单发同一条内容\n· 卡密池：每单从池子里领一张，不重发`,
    [...grid(MODES.map((m) => tap(`${m === g.mode ? "✅" : "・"} ${MODE_ZH[m]}`, `m.mode.${gid}.${m}`)), 1), line(tap("⬅️ 返回", `m.good.${gid}`))],
  );
}

export async function setMode(ctx: Ctx, uid: number, gid: number, mode: string): Promise<void> {
  if (!MODES.includes(mode as FulfillMode)) return;
  await revise(ctx.db, gid, { mode });
  await detail(ctx, uid, gid);
  if (mode === "card_pool") await start(ctx, uid, "cards.paste", String(gid));
  else if (mode === "group") await start(ctx, uid, "good.group", String(gid));
  else if (mode === "fixed_card") await start(ctx, uid, "good.fixed", String(gid));
}

/** 收款方式三选：兑换码不是第四种交付方式，只是「不用付钱」。 */
export async function payModes(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) return detail(ctx, uid, gid);
  await rewrite(
    ctx,
    uid,
    `「${g.title}」当前收款方式：${PAY_ZH[g.pay]}\n\n仅支付=只有付款入口；仅兑换码=不收款，只认码；\n支付+兑换码=两个入口都开。`,
    [...grid(PAYS.map((m) => tap(`${m === g.pay ? "✅" : "・"} ${PAY_ZH[m]}`, `m.pmode.${gid}.${m}`)), 1), line(tap("⬅️ 返回", `m.good.${gid}`))],
  );
}

export async function setPayMode(ctx: Ctx, uid: number, gid: number, pay: string): Promise<void> {
  if (!PAYS.includes(pay as PayMode)) return;
  await revise(ctx.db, gid, { pay });
  await detail(ctx, uid, gid);
  if (pay !== "pay") await vouchersHint(ctx, uid, gid);
}

async function vouchersHint(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const rows = await ctx.db.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE goods_id = ? AND state = 'new'").bind(gid).first<{ n: number }>();
  if ((rows?.n ?? 0) > 0) return;
  await rewrite(ctx, uid, "这件商品现在可以用兑换码了，但还没有可用的码。去生成一批？", [line(tap("🎟 生成兑换码", `m.vouchers.${gid}`), tap("稍后", `m.good.${gid}`))]);
}

/** 群权限自检（保存群 ID 与手动检查共用）。 */
export async function ping(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) return;
  if (!g.group_id) {
    await rewrite(ctx, uid, "还没填群 ID。", [line(tap("⬅️ 返回", `m.good.${gid}`))]);
    return;
  }
  const r = await probeGroup(ctx, g.group_id);
  await rewrite(ctx, uid, `群 ${g.group_id}\n\n${GROUP_HINT[r]}`, [line(tap("🔁 再查一次", `m.ping.${gid}`)), line(tap("⬅️ 返回", `m.good.${gid}`))]);
}

export async function moveUp(ctx: Ctx, uid: number, gid: number, dir: -1 | 1): Promise<void> {
  const ok = await nudge(ctx.db, gid, dir);
  await detail(ctx, uid, gid);
  if (!ok) await flash(ctx, uid, dir === -1 ? "已经排在最前面了。" : "已经排在最后面了。", 6);
}

export async function flipState(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const next = await flip(ctx.db, gid);
  await detail(ctx, uid, gid);
  await flash(ctx, uid, next ? `已切换为「${next === "live" ? "在售" : "下架"}」。` : "商品不存在。", 6);
}

/** 删除是危险动作：先武装，再确认，按钮里带一次性 token 防止连点。 */
export async function delAsk(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) return;
  await arm(ctx, uid, "delgood", String(gid));
  await rewrite(ctx, uid, `确认删除「${g.title}」？\n\n连同它的卡密池和兑换码一起删掉，订单记录保留。\n这一步不能撤销。`, [
    line(tap("✅ 确认删除", "m.del.yes"), tap("↩️ 取消", `m.good.${gid}`)),
  ]);
}

export async function delGo(ctx: Ctx, uid: number): Promise<void> {
  const gid = pnum((await takeArm(ctx, uid, "delgood")) ?? "", 0);
  await clearArm(ctx, uid, "delgood");
  if (!gid) {
    await rewrite(ctx, uid, "确认已经过期，请重新点删除。", [line(tap("⬅️ 商品列表", "m.goods"))]);
    return;
  }
  const g = await one(ctx.db, gid);
  await destroy(ctx.db, gid);
  await rewrite(ctx, uid, `已删除「${g?.title ?? gid}」及其卡密与兑换码。`, [line(tap("⬅️ 商品列表", "m.goods"))]);
}

// ---------------------------------------------------------------- 向导

define({
  id: "good.new",
  title: "🆕 新建商品",
  steps: [
    { k: "title", ask: "商品名称（会显示在前台按钮上）" },
    { k: "price", ask: "售价，单位元。可以带两位小数，例如 9.9", kind: "money" },
    { k: "detail", ask: "商品介绍正文（用户看到的说明）", kind: "multi", opt: true },
    { k: "cover", ask: "封面图 URL，没有就发「跳过」", kind: "cover", opt: true },
  ],
  async done(ctx, uid, got) {
    const id = await create(ctx.db, { title: got.title, price: Number(got.price), detail: got.detail ?? "", cover: got.cover ?? "" }, ctx.now);
    if (!id) return "创建失败，检查一下名称是否为空。";
    await modes(ctx, uid, id);
    return undefined;
  },
});

const FIELDS: Array<{ slug: string; field: keyof Good; kind: "text" | "money" | "multi" | "cover"; ask: string; opt?: boolean }> = [
  { slug: "title", field: "title", kind: "text", ask: "新的商品名称：" },
  { slug: "price", field: "price", kind: "money", ask: "新的售价（元）：" },
  { slug: "detail", field: "detail", kind: "multi", ask: "新的商品介绍正文：", opt: true },
  { slug: "cover", field: "cover", kind: "cover", ask: "新的封面：发图片链接，或直接发图；发「跳过」清除封面", opt: true },
  { slug: "group", field: "group_id", kind: "text", ask: "新的群 ID，例如 -1001234567890", opt: true },
  { slug: "fixed", field: "fixed_card", kind: "multi", ask: "新的固定卡密内容（所有订单都会收到这一条）", opt: true },
];

for (const f of FIELDS) {
  define({
    id: `good.${f.slug}`,
    title: "✏️ 修改商品字段",
    steps: [{ k: "v", ask: f.ask, kind: f.kind, opt: f.opt }],
    async done(ctx, uid, got, arg) {
      const gid = pnum(arg);
      const changes: Record<string, string | number> = {};
      changes[f.field as string] = f.kind === "money" && got.v !== "" ? Number(got.v) : got.v;
      await revise(ctx.db, gid, changes);
      await detail(ctx, uid, gid);
      if (f.field === "group_id") {
        const g = await one(ctx.db, gid);
        if (g?.group_id) {
          await flash(ctx, uid, GROUP_HINT[await probeGroup(ctx, g.group_id)], 20);
        } else {
          await flash(ctx, uid, "群 ID 已清空，自动拉群的商品付款后会发不出链接。", 15);
        }
      }
      return undefined;
    },
  });
}

/** 编辑入口分发：m.ed.<gid>.<slug> */
export async function edit(ctx: Ctx, uid: number, gid: number, slug: string): Promise<void> {
  const hit = FIELDS.find((f) => f.slug === slug);
  if (!hit) {
    await detail(ctx, uid, gid);
    return;
  }
  await start(ctx, uid, `good.${hit.slug}`, String(gid));
}

define({
  id: "good.sort",
  title: "🔀 调整本页顺序",
  steps: [{ k: "seq", ask: "按你想要的展示顺序，把这一页的商品编号依次发给我（空格或逗号分隔）。\n只影响本页。", kind: "seq" }],
  async done(ctx, uid, got, arg) {
    const ids = got.seq.split(/\s+/).map((s) => Number.parseInt(s, 10)).filter((n) => Number.isFinite(n));
    if (!ids.length) return "没解析出任何编号。";
    await reorderPage(ctx.db, pnum(arg, 1), ids);
    return `已按 ${ids.join(" → ")} 重排第 ${arg || 1} 页。`;
  },
});

export async function sortAsk(ctx: Ctx, uid: number, page: number): Promise<void> {
  const all = await every(ctx.db);
  const slice = all.slice((page - 1) * PER, page * PER);
  const body = slice.map((g) => `#${g.id} ${g.title}`).join("\n");
  await rewrite(ctx, uid, `第 ${page} 页当前顺序：\n${body}\n\n把编号按新顺序发给我即可。`, [line(tap("⬅️ 返回列表", `m.goods.${page}`))]);
  await start(ctx, uid, "good.sort", String(page));
}
