/**
 * 订单生命周期。
 *
 * 状态机：open →(核销/回调) paid →(发货成功) done，另有 open →(超时/取消) dead。
 * 关键约束都落在 SQL 的 WHERE 里，靠 D1 的单语句原子性避免重复发货，
 * 不做「先查再改」，那样在并发回调下会双发。
 */
import type { Ctx, Good, Order } from "../model.ts";
import { orderNo } from "../kernel/secure.ts";
import { expireAfter } from "../kernel/prefs.ts";

const FIELDS = "id,uid,goods_id,amount,provider,state,order_no,created_at,paid_at,done_at,voucher_id,origin,ticket";

/** 网页下单的订单归属：uid 恒为 0，靠 orders.ticket 定位领取页。 */
export const WEB = 0;

/** soft = true 用于「凭空多发一笔」的场景（抽奖中奖），别把这人正在等的付款单顺手关掉。 */
export async function open(ctx: Ctx, uid: number, g: Good, provider: string, origin = "pay", ticket = "", soft = false): Promise<Order | null> {
  for (let i = 0; i < 5; i++) {
    const no = orderNo(ctx.now);
    try {
      const r = await ctx.db
        .prepare(`INSERT INTO orders (uid, goods_id, amount, provider, state, order_no, created_at, origin, ticket) VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?) RETURNING ${FIELDS}`)
        .bind(uid, g.id, g.price, provider, no, ctx.now, origin, ticket || null)
        .first<Order>();
      if (!r) continue;
      // 同一用户同时只保留一张待支付单，避免旧单的付款链接被误用。
      // 网页订单 uid 都是 0，不做这件事，否则后来的人会把别人的待付单一键关掉。
      if (uid > WEB && !soft) await ctx.db.prepare("UPDATE orders SET state = 'dead' WHERE uid = ? AND state = 'open' AND id <> ?").bind(uid, r.id).run();
      return r;
    } catch {
      continue; // order_no 唯一索引冲突，重试
    }
  }
  return null;
}

/** 网页订单的领取页凭据；ticket 由调用方生成，撞唯一索引时这张单直接创建失败（可忽略概率，不重试）。 */
export function byTicket(db: D1Database, ticket: string): Promise<Order | null> {
  return db.prepare(`SELECT ${FIELDS} FROM orders WHERE ticket = ? AND uid = ?`).bind(ticket, WEB).first<Order>();
}

export function byNo(db: D1Database, no: string): Promise<Order | null> {
  return db.prepare(`SELECT ${FIELDS} FROM orders WHERE order_no = ?`).bind(no).first<Order>();
}

export function byId(db: D1Database, id: number): Promise<Order | null> {
  return db.prepare(`SELECT ${FIELDS} FROM orders WHERE id = ?`).bind(id).first<Order>();
}

/** /start 自救用：只取最近一笔已收款未完成订单，避免一次私聊重试一堆外呼。 */
export function latestPaid(db: D1Database, uid: number): Promise<Order | null> {
  return db.prepare(`SELECT ${FIELDS} FROM orders WHERE uid = ? AND state = 'paid' ORDER BY id DESC LIMIT 1`).bind(uid).first<Order>();
}

export async function mine(db: D1Database, uid: number, limit = 10): Promise<Order[]> {
  const r = await db.prepare(`SELECT ${FIELDS} FROM orders WHERE uid = ? ORDER BY id DESC LIMIT ?`).bind(uid, limit).all<Order>();
  return r.results;
}

/**
 * 原子地把待支付单标记为已支付。
 * 返回 null = 这条单已经被别的路径处理过（重复回调 / 已超时 / 已核销），调用方必须放弃发货。
 */
export async function settle(db: D1Database, no: string, now: number): Promise<Order | null> {
  return db
    .prepare(`UPDATE orders SET state = 'paid', paid_at = ? WHERE order_no = ? AND state = 'open' RETURNING ${FIELDS}`)
    .bind(now, no)
    .first<Order>();
}

export function finish(db: D1Database, id: number, now: number): Promise<unknown> {
  return db.prepare("UPDATE orders SET state = 'done', done_at = ? WHERE id = ? AND state <> 'done'").bind(now, id).run();
}

export async function close(db: D1Database, id: number, uid: number): Promise<boolean> {
  const r = await db.prepare("UPDATE orders SET state = 'dead' WHERE id = ? AND uid = ? AND state = 'open' RETURNING id").bind(id, uid).first<{ id: number }>();
  return !!r;
}

export async function overdue(ctx: Ctx, o: Order): Promise<boolean> {
  const span = await expireAfter(ctx, o.provider);
  return ctx.now - o.created_at > span;
}

/** 定时任务与前台「重新核对」都会顺手清理，避免只靠 cron 造成状态滞后。 */
export async function reap(db: D1Database, cutoff: number): Promise<number> {
  const r = await db.prepare("UPDATE orders SET state = 'dead' WHERE state = 'open' AND created_at < ? RETURNING id").bind(cutoff).all<{ id: number }>();
  return r.results.length;
}

export interface Ledger {
  rows: Array<Order & { title: string | null }>;
  total: number;
}

export async function ledger(
  db: D1Database,
  q: { state?: string; from?: number | null; to?: number | null; match?: string; page: number; size: number },
): Promise<Ledger> {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (q.state && q.state !== "all") {
    // 后台把 paid 与 done 合并成「已成交」展示
    if (q.state === "won") where.push("o.state IN ('paid','done')");
    else {
      where.push("o.state = ?");
      args.push(q.state);
    }
  }
  if (q.from) {
    where.push("o.created_at >= ?");
    args.push(q.from);
  }
  if (q.to) {
    where.push("o.created_at <= ?");
    args.push(q.to);
  }
  if (q.match) {
    where.push("(o.order_no LIKE ? OR CAST(o.uid AS TEXT) = ? OR g.title LIKE ?)");
    args.push(`%${q.match}%`, q.match, `%${q.match}%`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const join = "FROM orders o LEFT JOIN goods g ON g.id = o.goods_id";
  const total = (await db.prepare(`SELECT COUNT(*) AS n ${join} ${clause}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  const r = await db
    .prepare(`SELECT o.id,o.uid,o.goods_id,o.amount,o.provider,o.state,o.order_no,o.created_at,o.paid_at,o.done_at,o.voucher_id,o.origin,g.title AS name ${join} ${clause} ORDER BY o.id DESC LIMIT ? OFFSET ?`)
    .bind(...args, q.size, (q.page - 1) * q.size)
    .all<Order & { name: string | null }>();
  return { rows: r.results.map((x) => ({ ...x, title: x.name })), total };
}

/** 统计页用的聚合，时间口径由后台按本地时区算好后传入。 */
export async function tally(db: D1Database, from: number | null, to: number | null) {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (from) {
    where.push("o.created_at >= ?");
    args.push(from);
  }
  if (to) {
    where.push("o.created_at <= ?");
    args.push(to);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const wonClause = where.length ? `${clause} AND o.state IN ('paid','done')` : "WHERE o.state IN ('paid','done')";
  const all = (await db.prepare(`SELECT COUNT(*) AS n FROM orders o ${clause}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  const won = await db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(o.amount), 0) AS sum FROM orders o ${wonClause}`)
    .bind(...args)
    .first<{ n: number; sum: number }>();
  const top = await db
    .prepare(`SELECT COALESCE(g.title,'(已删除商品)') AS title, COUNT(*) AS n, COALESCE(SUM(o.amount),0) AS sum FROM orders o LEFT JOIN goods g ON g.id = o.goods_id ${wonClause} GROUP BY o.goods_id ORDER BY sum DESC LIMIT 5`)
    .bind(...args)
    .all<{ title: string; n: number; sum: number }>();
  return { all, won: won?.n ?? 0, sum: won?.sum ?? 0, top: top.results };
}
