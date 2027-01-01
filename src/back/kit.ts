/**
 * 后台共用件。
 *
 * 后台回调统一使用 m. 前缀，段间用点，参数只有数字与短码，
 * 任何自由文本都先落到 sessions 再由按钮触发，避免把内容拼进 callback_data。
 * 站长身份在这里判定一次，路由层拦掉所有非站长请求。
 */
import type { Ctx } from "../model.ts";
import { queued } from "../kernel/meter.ts";
import { isBoss } from "../kernel/runtime.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { sessDrop, sessGet, sessSet } from "../kernel/persist.ts";
import { report } from "../kernel/persist.ts";

/** 后台入口守卫：非站长一律不回内容，只给一句无关痛痒的拒绝。 */
export async function gate(ctx: Ctx, uid: number): Promise<boolean> {
  if (await isBoss(ctx, uid)) return true;
  await rewrite(ctx, uid, "这里没有你能用的东西。", [line(tap("🏠 首页", "f.home"))]).catch(() => {});
  return false;
}

/** 后台首页——每个子页面的「返回」都指这里。 */
export async function menu(ctx: Ctx, uid: number): Promise<void> {
  const d0 = Math.floor(ctx.now / 86400);
  const [goods, orders, open, lots, quota] = await Promise.all([
    ctx.db.prepare("SELECT COUNT(*) AS n FROM goods").first<{ n: number }>(),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE state IN ('paid','done')").first<{ n: number }>(),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE state = 'open'").first<{ n: number }>(),
    ctx.db.prepare("SELECT COUNT(*) AS n FROM lotteries WHERE state IN ('live','drawing')").first<{ n: number }>(),
    // 主键单行，多这一条查询换「一眼看到额度还剩多少」是划算的。
    // catch 兜一层：万一代码先上线、迁移还没跑，控制台不能被这一行数字带崩。
    ctx.db.prepare("SELECT reqs + cron AS n FROM usage_daily WHERE day = ?").bind(d0).first<{ n: number }>().catch(() => null),
  ]);
  // usage_daily 是攒 20 次请求才落库的，这里再并上本 isolate 没写回去的零头，数字才不至于常年显示 0
  const used = (quota?.n ?? 0) + queued();
  const body = [
    "🛠 控制台",
    "",
    `商品 ${goods?.n ?? 0} 件｜成交 ${orders?.n ?? 0} 笔｜待支付 ${open?.n ?? 0} 笔${lots?.n ? `｜抽奖 ${lots.n} 场进行中` : ""}`,
    `今日请求 ${used}/100,000（余 ${Math.max(0, 100_000 - used)}）`,
    "",
    "选一个方向进去。",
  ].join("\n");
  await rewrite(ctx, uid, body, [
    line(tap("🛍 商品", "m.goods"), tap("🧾 订单", "m.orders")),
    line(tap("💳 支付", "m.pay"), tap("📝 内容", "m.content")),
    line(tap("🎫 卡密/兑换码", "m.stock"), tap("🎲 群抽奖", "m.lot")),
    line(tap("📊 统计", "m.stats"), tap("🩺 自检", "m.tools")),
    line(tap("📜 日志", "m.logs"), tap("📉 额度", "m.quota")),
    line(tap("🏪 用户首页", "f.home")),
  ]);
}

export const pnum = (s: string | undefined, def = 0): number => {
  const n = Number.parseInt(s ?? "", 10);
  return Number.isFinite(n) ? n : def;
};

/** 翻页条：首页/上一页/页码/下一页/末页，越界自动钳制。 */
export function pager(cur: number, pages: number, mk: (p: number) => string) {
  const at = Math.min(Math.max(1, cur), pages);
  const row: ReturnType<typeof tap>[] = [];
  if (at > 1) row.push(tap("⏮", mk(1)), tap("◀", mk(at - 1)));
  row.push(tap(pages > 1 ? `${at}/${pages}` : "1/1", mk(at)));
  if (at < pages) row.push(tap("▶", mk(at + 1)), tap("⏭", mk(pages)));
  return [line(...row)];
}

export function kv(pairs: Array<[string, string | number | null | undefined]>): string {
  return pairs.filter(([, v]) => v !== null && v !== undefined && String(v) !== "").map(([k, v]) => `${k}：${v}`).join("\n");
}

/** 统计页的条形图，宽度可按屏幕调整。 */
export function bar(n: number, max: number, width = 14): string {
  if (max <= 0) return "░".repeat(width);
  const hit = Math.round((Math.min(n, max) / max) * width);
  return "█".repeat(hit) + "░".repeat(width - hit);
}

/** 自然日/月/年起点，按东八区算（后台看的是北京时间）。 */
export function period(kind: string, now: number): { from: number; to: number; label: string } {
  const d = new Date((now + 8 * 3600) * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  const utc = (yy: number, mm: number, dd: number, hh = 0) => Math.floor(Date.UTC(yy, mm, dd, hh) / 1000) - 8 * 3600;
  if (kind === "month") return { from: utc(y, m, 1), to: now, label: `${y}-${String(m + 1).padStart(2, "0")}` };
  if (kind === "year") return { from: utc(y, 0, 1), to: now, label: String(y) };
  if (kind === "all") return { from: 0, to: now, label: "全部" };
  return { from: utc(y, m, day), to: now, label: `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}` };
}

/** 解析「2026-01-01~2026-01-31」这类自定义区间。 */
export function span(input: string, now: number): { from: number; to: number } | null {
  const parts = input.trim().split(/[~～\-—]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const a = Date.parse(`${parts[0]}T00:00:00+08:00`);
  const b = Date.parse(`${parts[1]}T23:59:59+08:00`);
  if (Number.isNaN(a) || Number.isNaN(b) || a > b) return null;
  return { from: Math.floor(a / 1000), to: Math.floor(b / 1000) };
}

export const fmt = (t: number | null): string => (t ? new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ") : "-");

/** 记录一次后台动作（不改内容，只留痕，出事能回溯是谁点的）。 */
export async function trace(ctx: Ctx, uid: number, what: string): Promise<void> {
  await ctx.db.prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)").bind("admin", `${uid} ${what}`.slice(0, 800), ctx.now).run();
}

/** 二次确认：把待执行动作塞进会话（5 分钟有效），按钮上再点一次才真做。 */
export async function arm(ctx: Ctx, uid: number, key: string, payload: string): Promise<void> {
  await sessSet(ctx.db, uid, `arm.${key}`, payload);
}

export async function takeArm(ctx: Ctx, uid: number, key: string): Promise<string | null> {
  return sessGet<string>(ctx.db, uid, `arm.${key}`, 300);
}

export async function clearArm(ctx: Ctx, uid: number, key: string): Promise<void> {
  await sessDrop(ctx.db, uid, `arm.${key}`);
}

/** 危险动作的统一回执：成功/失败都通知站长并留痕。 */
export async function done(ctx: Ctx, uid: number, ok: boolean, what: string): Promise<void> {
  await trace(ctx, uid, `${ok ? "√" : "×"} ${what}`);
  if (!ok) await report(ctx, `[后台失败] ${what}（操作者 ${uid}）`, "admin.failed");
}
