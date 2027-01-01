/**
 * 后台：兑换码。
 *
 * 兑换码与卡密池是两种不同的数据：
 *   cards    = 商品交付内容本身
 *   vouchers = 购买凭证（核销后转成订单，再由订单完成发货）
 * 删除兑换码不会动订单，核销兑换码一定会留一张可查订单。
 */
import type { Ctx, VoucherState } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { report } from "../kernel/persist.ts";
import { one } from "../trade/catalog.ts";
import { browse, dump, fresh, halt, ingest, mint, pretty, strike, tidy } from "../trade/voucher.ts";
import { pager, pnum } from "./kit.ts";
import { define, start } from "./flow.ts";

const PER = 10;
const TABS: Array<[VoucherState | "all", string]> = [
  ["new", "未使用"],
  ["used", "已使用"],
  ["off", "已作废"],
  ["all", "全部"],
];

export async function page(ctx: Ctx, uid: number, gid: number, state: VoucherState | "all" = "new", at = 1): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) {
    await rewrite(ctx, uid, "商品不存在。", [line(tap("⬅️ 商品列表", "m.goods"))]);
    return;
  }
  const { rows, total } = await browse(ctx.db, gid, state, at, PER);
  const pages = Math.max(1, Math.ceil(total / PER));
  const n = await fresh(ctx.db, gid);

  const body = [
    `🎟 ${g.title} 的兑换码`,
    "",
    `可用 ${n} 枚｜当前筛选「${TAB_S[state]}」${total} 枚`,
    `收款方式：${g.pay === "code" ? "仅兑换码" : g.pay === "both" ? "支付+兑换码" : "仅支付（码暂不生效）"}`,
    "",
    ...(rows.length
      ? rows.map((v) => {
          const who = v.state === "used" ? `→ 用户 ${v.uid ?? "?"}${v.order_id ? `／订单 ${v.order_id}` : ""}` : v.batch ? `批次 ${v.batch}` : "";
          return `${pretty(v.code)}  ${who}`;
        })
      : ["（这一类还没有码）"]),
    "",
    "每款商品的码互相独立，A 商品的码在 B 商品上永远兑不动。",
  ].join("\n");

  const rows2 = [
    line(tap("✨ 生成一批", `m.vch.mint.${gid}`), tap("📥 导入", `m.vch.in.${gid}`)),
    line(tap("📤 导出可用", `m.vch.ex.${gid}`), tap("🚫 整批作废", `m.vch.halt.${gid}`)),
    line(tap("🗑 删除单枚", `m.vch.kill.${gid}`)),
    line(...TABS.map(([s, l]) => tap(s === state ? `✅${l}` : l, `m.vch.${gid}.${s}.1`))),
  ];
  rows2.push(...pager(at, pages, (p) => `m.vch.${gid}.${state}.${p}`));
  rows2.push(line(tap("⬅️ 返回商品", `m.good.${gid}`)));
  await rewrite(ctx, uid, body, rows2);
}

const TAB_S: Record<string, string> = { new: "未使用", used: "已使用", off: "已作废", all: "全部" };

/** 生成为空壳：真正的批量写入在 trade/voucher.ts 的单事务里完成。 */
define({
  id: "vch.mint",
  title: "✨ 生成兑换码",
  steps: [
    { k: "count", ask: "生成多少枚？（1–500）", kind: "num" },
    { k: "prefix", ask: "前缀（可选，用来区分活动），例如 SPRING；不需要就发「跳过」", kind: "text", opt: true },
  ],
  async done(ctx, uid, got, arg) {
    const gid = pnum(arg);
    const r = await strike(ctx, gid, pnum(got.count, 1), got.prefix ?? "");
    const g = await one(ctx.db, gid);
    await sendList(ctx, uid, `${g?.title ?? gid}_codes_${r.batch}.txt`, r.list);
    return `已生成 ${r.count} 枚，批次 ${r.batch}。同一批可以整体作废。\n\n码表已作为文件发给你，前 12 枚：\n${r.list.slice(0, 12).join("\n")}`;
  },
});

define({
  id: "vch.paste",
  title: "📥 导入兑换码",
  steps: [{ k: "body", ask: "把已有的兑换码一行一枚贴上来（重复与无效的会自动跳过）。", kind: "multi" }],
  async done(ctx, uid, got, arg) {
    const r = await ingest(ctx, pnum(arg), got.body);
    return `新增 ${r.added} 枚，重复 ${r.dup} 枚，格式无效 ${r.bad} 行。`;
  },
});

define({
  id: "vch.halt",
  title: "🚫 整批作废",
  steps: [{ k: "batch", ask: "把批次号发给我（生成/导入时那个 B…/I… 编号）。已使用的码不受影响。", kind: "code" }],
  async done(ctx, uid, got, arg) {
    const n = await halt(ctx, pnum(arg), got.batch.trim().toUpperCase());
    return n ? `批次 ${got.batch.toUpperCase()} 已作废 ${n} 枚。` : `没找到批次 ${got.batch.toUpperCase()} 下未使用的码。`;
  },
});

define({
  id: "vch.kill",
  title: "🗑 删除单枚",
  steps: [{ k: "codes", ask: "把要删的兑换码贴上来（空格或换行分隔），只删未使用的。", kind: "multi" }],
  async done(ctx, uid, got, arg) {
    const codes = [...new Set(got.codes.split(/\s+/).map((s) => tidy(s)).filter((s) => s.length >= 7))];
    const gid = pnum(arg);
    let gone = 0;
    for (const c of codes) {
      const r = await ctx.db.prepare("DELETE FROM vouchers WHERE goods_id = ? AND code = ? AND state = 'new' RETURNING id").bind(gid, c).first<{ id: number }>();
      if (r) gone++;
    }
    await report(ctx, `[兑换码删除] 商品 ${gid} 删除 ${gone}/${codes.length} 枚（操作者 ${uid}）`, "voucher.delete");
    return `已删除 ${gone} 枚，跳过 ${codes.length - gone} 枚（不存在或已使用）。`;
  },
});

/** 批次概览，方便站长决定要不要整批作废。 */
export async function batches(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const r = await ctx.db
    .prepare("SELECT batch, COUNT(*) AS n, SUM(state='new') AS free FROM vouchers WHERE goods_id = ? GROUP BY batch ORDER BY batch DESC LIMIT 12")
    .bind(gid)
    .all<{ batch: string; n: number; free: number }>();
  const body = r.results.length
    ? r.results.map((b) => `${b.batch}：共 ${b.n} 枚，未使用 ${b.free} 枚`).join("\n")
    : "还没有生成或导入过兑换码。";
  await rewrite(ctx, uid, `📦 批次列表\n\n${body}`, [line(tap("🚫 按批次作废", `m.vch.halt.${gid}`)), line(tap("⬅️ 返回", `m.vouchers.${gid}`))]);
}

export async function exportNew(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const list = await dump(ctx.db, gid, "new");
  if (!list.length) {
    await rewrite(ctx, uid, "没有可导出的未使用兑换码。", [line(tap("⬅️ 返回", `m.vouchers.${gid}`))]);
    return;
  }
  const g = await one(ctx.db, gid);
  await sendList(ctx, uid, `${g?.title ?? gid}_vouchers_${new Date(ctx.now * 1000).toISOString().slice(0, 10)}.txt`, list);
  await rewrite(ctx, uid, `已导出 ${list.length} 枚未使用兑换码。`, [line(tap("⬅️ 返回", `m.vouchers.${gid}.new.1`))]);
}

async function sendList(ctx: Ctx, uid: number, name: string, list: string[]): Promise<void> {
  const fd = new FormData();
  fd.append("chat_id", String(uid));
  fd.append("caption", `${list.length} 枚`);
  fd.append("document", new Blob([list.join("\n")], { type: "text/plain" }), name);
  await ctx.bot.send(uid, "sendDocument", fd);
}

/** 站长手动补一枚码的样式预览（不入库），用于发给客户前的核对。 */
export function sample(): string {
  return mint("DEMO");
}

export function mintFlow(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "vch.mint", String(gid));
}
export function importFlow(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "vch.paste", String(gid));
}
export function haltFlow(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "vch.halt", String(gid));
}
export function killFlow(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "vch.kill", String(gid));
}
