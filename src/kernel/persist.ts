/**
 * 持久层原语。
 *
 * 配置、会话、限流、消息游标和审计留痕统一落到 D1：
 *   options   → 键值配置
 *   sessions  → 每个用户的向导和待办状态
 *   limits    → 固定窗口限流
 *   cursors   → 每个会话每个槽位的最后一条消息
 *   logs      → 后台动作留痕
 */
import type { Ctx } from "../model.ts";

// ---------------------------------------------------------------- options

export async function opt(db: D1Database, k: string, def = ""): Promise<string> {
  const r = await db.prepare("SELECT v FROM options WHERE k = ?").bind(k).first<{ v: string }>();
  return r?.v ?? def;
}

export async function optSet(db: D1Database, k: string, v: string): Promise<void> {
  await db.prepare("INSERT INTO options (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at").bind(k, v, Math.floor(Date.now() / 1000)).run();
}

export async function optDrop(db: D1Database, k: string): Promise<void> {
  await db.prepare("DELETE FROM options WHERE k = ?").bind(k).run();
}

/** 布尔型配置，默认开。 */
export async function optOn(db: D1Database, k: string, def = true): Promise<boolean> {
  const v = await opt(db, k, def ? "1" : "0");
  return v === "1" || v === "true";
}

export async function optNum(db: D1Database, k: string, def: number): Promise<number> {
  const v = await opt(db, k, String(def));
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

// ---------------------------------------------------------------- sessions

const STALE = 900;

export async function sessGet<T = unknown>(db: D1Database, uid: number, k: string, ttl = STALE): Promise<T | null> {
  const row = await db.prepare("SELECT v, updated_at FROM sessions WHERE uid = ? AND k = ?").bind(uid, k).first<{ v: string; updated_at: number }>();
  if (!row) return null;
  if (Math.floor(Date.now() / 1000) - row.updated_at > ttl) {
    await sessDrop(db, uid, k);
    return null;
  }
  try {
    return JSON.parse(row.v) as T;
  } catch {
    return null;
  }
}

export async function sessSet(db: D1Database, uid: number, k: string, v: unknown): Promise<void> {
  await db
    .prepare("INSERT INTO sessions (uid, k, v, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(uid, k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at")
    .bind(uid, k, JSON.stringify(v ?? null), Math.floor(Date.now() / 1000))
    .run();
}

export async function sessDrop(db: D1Database, uid: number, k: string): Promise<void> {
  await db.prepare("DELETE FROM sessions WHERE uid = ? AND k = ?").bind(uid, k).run();
}

// ---------------------------------------------------------------- limits

/**
 * 固定窗口计数，返回 true = 放行。
 * 单条 upsert 完成「不存在则建、存在则自增」，避免先读后写竞态。
 * 第一次超限会往 logs 写一行 `limit`（scope + 谁 + 命中数），网页侧的「谁」就是来源 IP。
 */
export async function allow(db: D1Database, scope: string, who: number | string, cap: number, span: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const bucket = `${scope}.${who}.${Math.floor(now / span)}`;
  await db.prepare("INSERT INTO limits (bucket, hits, expires_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1").bind(bucket, now + span * 2).run();
  const row = await db.prepare("SELECT hits FROM limits WHERE bucket = ?").bind(bucket).first<{ hits: number }>();
  const hits = row?.hits ?? 0;
  // 撞墙的第一下留一行痕，之后同一个窗口不再写：桶过期后 limits 就被 cron 清了，
  // 没有这行事后根本查不出是谁在刷；只写第一下也是为了让攻击者刷不爆 logs。
  if (hits === cap + 1) {
    await db.prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)").bind("limit", `${scope} ${who} ${hits}/${cap}`, now).run().catch(() => {});
  }
  return hits <= cap;
}

// ---------------------------------------------------------------- cursors

export type Slot = "main" | "notice" | "receipt";

/** 记住某会话某槽位的消息 id，供「同屏替换」使用。 */
export async function cursorSave(db: D1Database, cid: number, slot: Slot, mid: number): Promise<void> {
  await db
    .prepare("INSERT INTO cursors (cid, slot, mid) VALUES (?, ?, ?) ON CONFLICT(cid, slot) DO UPDATE SET mid = excluded.mid")
    .bind(cid, slot, mid)
    .run();
}

export async function cursorTake(db: D1Database, cid: number, slot: Slot): Promise<number | null> {
  const r = await db.prepare("SELECT mid FROM cursors WHERE cid = ? AND slot = ?").bind(cid, slot).first<{ mid: number }>();
  return r?.mid ?? null;
}

export async function cursorDrop(db: D1Database, cid: number, slot: Slot): Promise<void> {
  await db.prepare("DELETE FROM cursors WHERE cid = ? AND slot = ?").bind(cid, slot).run();
}

// ---------------------------------------------------------------- isolate cache

const box = new Map<string, { at: number; val: unknown }>();

/** 商品列表/通道表这类高频只读，用 isolate 局部 5 秒缓存省 D1 读额。 */
export async function memo<T>(k: string, ms: number, fn: () => Promise<T>): Promise<T> {
  const hit = box.get(k);
  const now = Date.now();
  if (hit && now - hit.at < ms) return hit.val as T;
  const val = await fn();
  box.set(k, { at: now, val });
  return val;
}

export function forget(prefix?: string): void {
  if (!prefix) box.clear();
  else for (const k of [...box.keys()]) if (k.startsWith(prefix)) box.delete(k);
}

// ---------------------------------------------------------------- audit

/** 只留痕不吵站长：批量动作（抽奖一次成交六七单）用这个，收尾再汇总播一条。 */
export async function note(ctx: Ctx, body: string, kind: string): Promise<void> {
  await ctx.db
    .prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)")
    .bind(kind, body.slice(0, 800), ctx.now)
    .run()
    .catch(() => {});
}

/** 给站长发消息 + 落一条留痕。发送失败不抛，避免拖垮主流程。 */
export async function report(ctx: Ctx, body: string, kind?: string): Promise<void> {
  await ctx.bot.say(ctx.boss, body).catch(() => {});
  if (kind) {
    await ctx.db
      .prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)")
      .bind(kind, body.slice(0, 800), ctx.now)
      .run()
      .catch(() => {});
  }
}
