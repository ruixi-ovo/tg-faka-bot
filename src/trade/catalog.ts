/**
 * 商品与库存。
 *
 * 交付方式（mode）和收款方式（pay）是两个正交字段：
 * 兑换码可以兑任何商品——拉群、卡池、固定卡密都复用同一套发货逻辑，
 * 不需要为「兑换码商品」单独写一条交付分支。
 */
import type { FulfillMode, Good, PayMode } from "../model.ts";
import { forget, memo } from "../kernel/persist.ts";

const FIELDS = "id,title,price,cover,detail,group_id,mode,fixed_card,pay,state,rank,created_at";
const ORDER = "ORDER BY COALESCE(rank, id) DESC, id DESC";

/** 上架商品列表：前台每次首页都要读，做 5 秒 isolate 缓存。 */
export function live(db: D1Database): Promise<Good[]> {
  return memo("goods.live", 5000, async () => {
    const r = await db.prepare(`SELECT ${FIELDS} FROM goods WHERE state = 'live' ${ORDER}`).all<Good>();
    return r.results;
  });
}

export function every(db: D1Database): Promise<Good[]> {
  return memo("goods.every", 5000, async () => {
    const r = await db.prepare(`SELECT ${FIELDS} FROM goods ${ORDER}`).all<Good>();
    return r.results;
  });
}

export async function one(db: D1Database, id: number): Promise<Good | null> {
  return db.prepare(`SELECT ${FIELDS} FROM goods WHERE id = ?`).bind(id).first<Good>();
}

/** 卡池商品的剩余卡密数；其它交付方式不看库存，返回 null。 */
export async function stock(db: D1Database, g: Good): Promise<number | null> {
  if (g.mode !== "card_pool") return null;
  const r = await db.prepare("SELECT COUNT(*) AS n FROM cards WHERE goods_id = ? AND order_id IS NULL").bind(g.id).first<{ n: number }>();
  return r?.n ?? 0;
}

const COLUMNS: Record<string, string> = {
  title: "text",
  price: "num",
  cover: "text",
  detail: "text",
  group_id: "text",
  mode: "text",
  fixed_card: "text",
  pay: "text",
  state: "text",
  rank: "num",
};

/** 交付方式与收款方式：前端按钮、后台表单、发货分支都以这两个枚举为准。 */
export const MODES: FulfillMode[] = ["group", "fixed_card", "card_pool"];
export const PAYS: PayMode[] = ["pay", "code", "both"];
export const MODE_ZH: Record<FulfillMode, string> = { group: "自动拉群", fixed_card: "固定卡密", card_pool: "卡密池" };
export const PAY_ZH: Record<PayMode, string> = { pay: "仅支付", code: "仅兑换码", both: "支付+兑换码" };

export async function create(db: D1Database, g: Partial<Good> & { title: string; price: number }, now: number): Promise<number | null> {
  try {
    const r = await db
      .prepare(`INSERT INTO goods (title, price, cover, detail, group_id, mode, fixed_card, pay, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'live', ?) RETURNING id`)
      .bind(g.title, g.price, g.cover ?? "", g.detail ?? "", g.group_id ?? "", g.mode ?? "group", g.fixed_card ?? "", g.pay ?? "pay", now)
      .first<{ id: number }>();
    forget("goods.");
    return r?.id ?? null;
  } catch {
    return null;
  }
}

/** 只接受白名单列，避免把用户输入拼进 SQL。 */
export async function revise(db: D1Database, id: number, changes: Record<string, string | number>): Promise<boolean> {
  const keys = Object.keys(changes).filter((k) => COLUMNS[k]);
  if (!keys.length) return false;
  const sql = `UPDATE goods SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`;
  const stmt = db.prepare(sql).bind(...keys.map((k) => (COLUMNS[k] === "num" ? Number(changes[k]) : String(changes[k]))), id);
  await stmt.run();
  forget("goods.");
  return true;
}

export async function destroy(db: D1Database, id: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM cards WHERE goods_id = ?").bind(id),
    db.prepare("DELETE FROM vouchers WHERE goods_id = ?").bind(id),
    db.prepare("DELETE FROM goods WHERE id = ?").bind(id),
  ]);
  forget("goods.");
}

export async function flip(db: D1Database, id: number): Promise<string | null> {
  const g = await one(db, id);
  if (!g) return null;
  const next = (g.state || "live") === "live" ? "off" : "live";
  await db.prepare("UPDATE goods SET state = ? WHERE id = ?").bind(next, id).run();
  forget("goods.");
  return next;
}

/**
 * 整页重排：把这一页现有的 rank 值按新顺序回填。
 * 只动本页，其它页的相对位置不受影响。
 */
export async function reorderPage(db: D1Database, page: number, idsInOrder: number[]): Promise<void> {
  const rows = await db.prepare(`SELECT id, COALESCE(rank, id) AS r FROM goods ${ORDER} LIMIT 10 OFFSET ?`).bind((page - 1) * 10).all<{ id: number; r: number }>();
  const values = rows.results.map((x) => x.r);
  const stmts = idsInOrder
    .map((id, i) => (i < values.length ? db.prepare("UPDATE goods SET rank = ? WHERE id = ?").bind(values[i], id) : null))
    .filter(Boolean) as D1PreparedStatement[];
  if (stmts.length) await db.batch(stmts);
  forget("goods.");
}

/** 上移/下移一格：跟邻居换 rank，若 rank 相同则错开 1。 */
export async function nudge(db: D1Database, id: number, dir: -1 | 1): Promise<boolean> {
  const cur = await db.prepare("SELECT COALESCE(rank, id) AS r FROM goods WHERE id = ?").bind(id).first<{ r: number }>();
  if (!cur) return false;
  // dir=-1 表示往列表上方移动，列表是 rank 降序，所以要找比它大的最近一个
  const cmp = dir === -1 ? ">" : "<";
  const ord = dir === -1 ? "ASC" : "DESC";
  const nb = await db.prepare(`SELECT COALESCE(rank, id) AS r FROM goods WHERE COALESCE(rank, id) ${cmp} ? ORDER BY COALESCE(rank, id) ${ord} LIMIT 1`).bind(cur.r).first<{ r: number }>();
  if (!nb) return false;
  await db.prepare("UPDATE goods SET rank = ? WHERE id = ?").bind(dir === -1 ? nb.r + 1 : nb.r - 1, id).run();
  forget("goods.");
  return true;
}
