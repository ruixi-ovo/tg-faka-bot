/**
 * 后台：订单。
 *
 * 筛选（状态 + 时间）与搜索都编在回调路径里，翻页时参数一起带上；
 * 搜索词太长进不了 callback_data，所以走向导把词落到 sessions，再拼进查询。
 */
import type { Ctx } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { allow, report } from "../kernel/persist.ts";
import { one } from "../trade/catalog.ts";
import { byId, ledger, settle } from "../trade/order.ts";
import { resend, ship } from "../trade/fulfill.ts";
import { bar, fmt, kv, pager, period, span } from "./kit.ts";
import { define, start } from "./flow.ts";

const PER = 8;
const FILTERS: Array<[string, string]> = [
  ["all", "全部"],
  ["open", "待支付"],
  ["won", "已成交"],
  ["done", "已发货"],
  ["dead", "已关闭"],
];
const ZH: Record<string, string> = { open: "待支付", paid: "已支付待发货", done: "已完成", dead: "已关闭" };

export interface Query {
  st: string;
  range: string;
  page: number;
}

export async function list(ctx: Ctx, uid: number, q: Query): Promise<void> {
  const { from, to, label } = period(q.range, ctx.now);
  const word = (await ctx.db.prepare("SELECT v FROM sessions WHERE uid = ? AND k = 'osearch'").bind(uid).first<{ v: string }>())?.v;
  const match = word ? String(JSON.parse(word)) : "";
  const { rows, total } = await ledger(ctx.db, { state: q.st, from, to, match, page: q.page, size: PER });
  const pages = Math.max(1, Math.ceil(total / PER));
  const mk = (p: number) => `m.olist.${q.st}.${q.range}.${p}`;

  const body = [
    `🧾 订单（${label}${match ? `｜搜索「${match}」` : ""}）共 ${total} 条`,
    "",
    ...(rows.length
      ? rows.map((o) => {
          const tag = { open: "🕓", paid: "📦", done: "✅", dead: "✖" }[o.state];
          return `${tag} #${o.id} ${o.order_no}\n   ${o.title ?? "(商品已删除)"} ¥${o.amount}｜${ZH[o.state]}｜用户 ${o.uid}｜${fmt(o.created_at)}`;
        })
      : ["（没有符合条件的订单）"]),
  ].join("\n");

  const rows2 = [line(...FILTERS.map(([s, l]) => tap(s === q.st ? `✅${l}` : l, `m.olist.${s}.${q.range}.1`)))];
  rows2.push(line(tap("今日", `m.olist.${q.st}.day.1`), tap("本月", `m.olist.${q.st}.month.1`), tap("今年", `m.olist.${q.st}.year.1`), tap("全部", `m.olist.${q.st}.all.1`)));
  if (total > PER) rows2.push(...pager(q.page, pages, mk));
  rows2.push(line(tap("🔎 搜索", "m.osearch"), tap("📊 统计", "m.stats"), tap("🧹 关待支付", "m.oclose.ask")));
  if (match) rows2.unshift(line(tap(`✖ 清除搜索「${match.slice(0, 12)}」`, "m.oclear")));
  rows2.push(line(tap("🏠 控制台", "m.menu")));
  await rewrite(ctx, uid, body, rows2);
}

define({
  id: "order.search",
  title: "🔎 订单搜索",
  steps: [{ k: "q", ask: "输入订单号、用户 ID 或商品名称的关键字。", kind: "text" }],
  async done(ctx, uid, got) {
    const word = got.q.trim().slice(0, 40);
    await ctx.db
      .prepare("INSERT INTO sessions (uid, k, v, updated_at) VALUES (?, 'osearch', ?, ?) ON CONFLICT(uid, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at")
      .bind(uid, JSON.stringify(word), ctx.now)
      .run();
    await list(ctx, uid, { st: "all", range: "all", page: 1 });
    return undefined;
  },
});

export async function clearSearch(ctx: Ctx, uid: number): Promise<void> {
  await ctx.db.prepare("DELETE FROM sessions WHERE uid = ? AND k = 'osearch'").bind(uid).run();
}

export async function detail(ctx: Ctx, uid: number, oid: number, from = "m.orders"): Promise<void> {
  const o = await byId(ctx.db, oid);
  if (!o) {
    await rewrite(ctx, uid, "订单不存在。", [line(tap("⬅️ 返回", from))]);
    return;
  }
  const g = await one(ctx.db, o.goods_id);
  const inv = await ctx.db.prepare("SELECT link, expires_at, dead FROM invites WHERE order_id = ? ORDER BY id DESC LIMIT 2").bind(o.id).all<{ link: string; expires_at: number; dead: number }>();
  const vch = o.voucher_id ? await ctx.db.prepare("SELECT code FROM vouchers WHERE id = ?").bind(o.voucher_id).first<{ code: string }>() : null;
  const body = `🧾 订单 #${o.id}\n\n${kv([
    ["单号", o.order_no],
    ["商品", `${g?.title ?? "(已删除)"} #${o.goods_id}`],
    ["金额", `¥${o.amount}`],
    ["状态", ZH[o.state] ?? o.state],
    ["来源", o.origin === "code" ? "兑换码" : o.origin === "web" ? "网页下单" : "用户下单"],
    ["通道", o.provider],
    ["用户", o.uid > 0 ? o.uid : "网页买家（无 TG，走领取页）"],
    ["创建", fmt(o.created_at)],
    ["支付", fmt(o.paid_at)],
    ["完成", fmt(o.done_at)],
    ["兑换码", vch?.code],
  ])}\n\n${inv.results.length ? `邀请链接：\n${inv.results.map((i) => `${i.dead ? "已作废" : "有效至 " + fmt(i.expires_at)}\n${i.link}`).join("\n")}` : "（无邀请链接记录）"}`;

  const rows = [];
  if (o.state === "open") rows.push(line(tap("✅ 手动确认收款", `m.opaid.${o.id}`)));
  if (g?.mode === "group") rows.push(line(tap("🔁 补发入群链接", `m.oresend.${o.id}`)));
  if (g?.mode !== "group" && o.state !== "done") rows.push(line(tap("🔁 重试发货", `m.opaid.${o.id}`)));
  rows.push(line(tap("🗑 删除订单", `m.odel.${o.id}`), tap("📦 商品", `m.good.${o.goods_id}`)));
  rows.push(line(tap("⬅️ 返回", from), tap("🏠 控制台", "m.menu")));
  await rewrite(ctx, uid, body, rows);
}

/** 手动放行：绕过支付直接发货，用率限流 + 留痕，站长误点也能追回。 */
export async function forcePaid(ctx: Ctx, uid: number, oid: number): Promise<void> {
  if (!(await allow(ctx.db, "force", uid, 10, 60))) {
    await rewrite(ctx, uid, "操作太快了，歇一秒。", [line(tap("⬅️ 返回", "m.orders"))]);
    return;
  }
  const o = await byId(ctx.db, oid);
  if (!o) return;
  const g = await one(ctx.db, o.goods_id);
  let target = o;
  if (o.state === "open") {
    const got = await settle(ctx.db, o.order_no, ctx.now);
    if (!got) {
      await detail(ctx, uid, oid);
      return;
    }
    target = got;
  } else if (o.state === "dead") {
    await ctx.db.prepare("UPDATE orders SET state = 'paid', paid_at = ? WHERE id = ?").bind(ctx.now, oid).run();
    target = { ...o, state: "paid", paid_at: ctx.now };
  }
  if (target.state === "paid") {
    const res = await ship(ctx, target, g);
    await report(ctx, `[人工放行] 订单 ${o.order_no} 由 ${uid} 手动发货：${res.ok ? "成功" : `未完成（${res.reason ?? ""}）`}`, "admin.force");
    await detail(ctx, uid, oid);
    return;
  }
  await rewrite(ctx, uid, "这笔订单已经是完成状态了。", [line(tap("⬅️ 返回", `m.order.${oid}`))]);
}

export async function forceResend(ctx: Ctx, uid: number, oid: number): Promise<void> {
  const o = await byId(ctx.db, oid);
  const g = o ? await one(ctx.db, o.goods_id) : null;
  if (!o || !g) return;
  if (g.mode !== "group") {
    await rewrite(ctx, uid, "这件商品不是拉群发货，没有补发链接这一说。", [line(tap("⬅️ 返回", `m.order.${oid}`))]);
    return;
  }
  const note = await resend(ctx, o, g);
  await report(ctx, `[补发] 订单 ${o.order_no}：${note}`, "admin.resend");
  await rewrite(ctx, uid, note, [line(tap("🔁 再补一次", `m.oresend.${oid}`)), line(tap("⬅️ 返回", `m.order.${oid}`))]);
}

export async function delAsk(ctx: Ctx, uid: number, oid: number): Promise<void> {
  await rewrite(ctx, uid, `确认删除订单 #${oid}？\n\n这条记录删掉之后统计里也不会再有它。`, [
    line(tap("✅ 确认删除", `m.odel.yes.${oid}`), tap("↩️ 取消", `m.order.${oid}`)),
  ]);
}

export async function delGo(ctx: Ctx, uid: number, oid: number): Promise<void> {
  const o = await byId(ctx.db, oid);
  await ctx.db.batch([
    ctx.db.prepare("DELETE FROM invites WHERE order_id = ?").bind(oid),
    ctx.db.prepare("DELETE FROM receipts WHERE order_id = ?").bind(oid),
    ctx.db.prepare("DELETE FROM orders WHERE id = ?").bind(oid),
  ]);
  await report(ctx, `[删除订单] #${oid} ${o?.order_no ?? ""}（操作者 ${uid}）`, "admin.del_order");
  await rewrite(ctx, uid, `已删除订单 #${oid}。`, [line(tap("⬅️ 订单列表", "m.orders"))]);
}

/** 批量关闭待支付单，操作前要求二次确认。 */
export async function closeOpenAsk(ctx: Ctx, uid: number): Promise<void> {
  const n = (await ctx.db.prepare("SELECT COUNT(*) AS c FROM orders WHERE state = 'open'").first<{ c: number }>())?.c ?? 0;
  await rewrite(ctx, uid, `当前有 ${n} 笔待支付订单，确认全部关闭？\n\n已经付了款但回调没到的单子会被关掉，请先核对再点。`, [
    line(tap("✅ 确认关闭", "m.oclose.go"), tap("↩️ 取消", "m.orders")),
  ]);
}

export async function closeOpenGo(ctx: Ctx, uid: number): Promise<void> {
  const r = await ctx.db.prepare("UPDATE orders SET state = 'dead' WHERE state = 'open' RETURNING id").all<{ id: number }>();
  await report(ctx, `[批量关闭] 待支付订单 ${r.results.length} 笔（操作者 ${uid}）`, "admin.close_open");
  await list(ctx, uid, { st: "open", range: "all", page: 1 });
}

/** 自定义时间段：一次输入 from~to。 */
define({
  id: "order.range",
  title: "📅 自定义时间",
  steps: [{ k: "v", ask: "写成 2026-01-01~2026-01-31 这样（含首尾，按北京时间）。", kind: "text" }],
  async done(ctx, uid, got) {
    const s = span(got.v, ctx.now);
    if (!s) return "没看懂这个时间段，请写 起~止，日期用 YYYY-MM-DD。";
    const r = await ctx.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS sum FROM orders WHERE state IN ('paid','done') AND created_at BETWEEN ? AND ?")
      .bind(s.from, s.to)
      .first<{ n: number; sum: number }>();
    return `${got.v}\n\n成交 ${r?.n ?? 0} 笔，金额 ¥${(r?.sum ?? 0).toFixed(2)}`;
  },
});

export function rangeFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "order.range");
}

export function searchFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "order.search");
}

/** 统计页：今日/本月/今年三段 + 商品排行。 */
export async function stats(ctx: Ctx, uid: number): Promise<void> {
  const segs: Array<[string, string]> = [
    ["day", "今日"],
    ["month", "本月"],
    ["year", "今年"],
    ["all", "累计"],
  ];
  const lines: string[] = ["📊 成交统计", ""];
  let max = 1;
  const acc: Array<{ label: string; n: number; sum: number }> = [];
  for (const [k, l] of segs) {
    const { from, to } = period(k, ctx.now);
    const r = await ctx.db
      .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS sum FROM orders WHERE state IN ('paid','done') AND created_at >= ? AND created_at <= ?")
      .bind(from, to)
      .first<{ n: number; sum: number }>();
    acc.push({ label: l, n: r?.n ?? 0, sum: r?.sum ?? 0 });
    max = Math.max(max, r?.n ?? 0);
  }
  for (const a of acc) lines.push(`${a.label}  ${bar(a.n, max)} ${a.n} 笔 / ¥${a.sum.toFixed(2)}`);

  const top = await ctx.db
    .prepare("SELECT COALESCE(g.title,'(已删除)') AS title, COUNT(*) AS n, SUM(o.amount) AS sum FROM orders o LEFT JOIN goods g ON g.id = o.goods_id WHERE o.state IN ('paid','done') GROUP BY o.goods_id ORDER BY n DESC LIMIT 5")
    .all<{ title: string; n: number; sum: number }>();
  lines.push("", "热售榜：");
  lines.push(...(top.results.length ? top.results.map((t, i) => `${i + 1}. ${t.title} ×${t.n}（¥${t.sum.toFixed(2)}）`) : ["（还没有成交）"]));

  const pend = await ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE state = 'paid'").first<{ n: number }>();
  if ((pend?.n ?? 0) > 0) lines.push("", `⚠️ 已收款但未发货 ${pend?.n} 笔，去「已成交」筛选里处理。`);
  await rewrite(ctx, uid, lines.join("\n"), [
    line(tap("🧾 已成交", "m.olist.won.day.1"), tap("📅 自定义区间", "m.orange")),
    line(tap("🏠 控制台", "m.menu")),
  ]);
}

