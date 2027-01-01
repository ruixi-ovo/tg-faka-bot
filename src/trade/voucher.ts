/**
 * 兑换码（voucher）。
 *
 * 兑换码按商品隔离，设计目标是「某款商品有专门的兑换码，互不通用」。
 * 落地方式有三层：
 *   1. 数据层：vouchers.goods_id NOT NULL，核销语句的 WHERE 里必须带 goods_id，
 *      跨商品用码在 SQL 层就不可能成功，不依赖应用层判断。
 *   2. 并发层：核销是一条 `UPDATE … WHERE state='new' RETURNING` 的原子抢占，
 *      同一码被两个人同时提交只会有一个拿到行，另一个看到 0 行直接失败。
 *   3. 语义层：兑换码是「购买凭证」而不是「登录凭证」，核销成功后仍然生成一张
 *      正常订单（origin='code'），再走统一的 fulfill 发货，所以拉群/卡池/固定卡密
 *      三种商品都能用码兑换，后台也能在订单列表里查到这笔兑换记录。
 */
import type { Ctx, Order, Voucher, VoucherState } from "../model.ts";
import { ALNUM, nonce } from "../kernel/secure.ts";
import { allow, note, report } from "../kernel/persist.ts";
import { one, stock } from "./catalog.ts";
import { finish, open, settle } from "./order.ts";
import { ship } from "./fulfill.ts";

const GROUPS = 3;
const CHUNK = 4;

/** 生成形如 XXXX-XXXX-XXX 的码（去掉 I/O/0/1，人工抄写不易错）。 */
export function mint(prefix = ""): string {
  const head = prefix ? prefix.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6) + "-" : "";
  const body: string[] = [];
  for (let i = 0; i < GROUPS; i++) body.push(nonce(i === GROUPS - 1 ? CHUNK - 1 : CHUNK, ALNUM));
  return head + body.join("-");
}

/**
 * 归一化：大写、去掉一切分隔符。库里存的就是这个形式。
 * 早期版本想「按 4 位重切方便阅读」，结果带前缀的码（VIP-XXXX-XXXX）和
 * 管理员粘贴的外部码表重切后跟库存对不上，永远兑不了 —— 显示交给 pretty()，
 * 存储与比对只认这个无分隔形式。
 */
export function tidy(input: string): string {
  return String(input ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** 仅用于展示：每 4 位加一个连字符。 */
export function pretty(code: string): string {
  const c = tidy(code);
  const parts: string[] = [];
  for (let i = 0; i < c.length; i += CHUNK) parts.push(c.slice(i, i + CHUNK));
  return parts.join("-");
}

export interface Strike {
  count: number;
  batch: string;
  list: string[];
}

/** 批量生成。整批放进一个 D1 batch（单事务），不会出现「生成一半」。 */
export async function strike(ctx: Ctx, goodsId: number, want: number, prefix = ""): Promise<Strike> {
  const n = Math.max(1, Math.min(500, Math.floor(want)));
  const batch = `B${ctx.now.toString(36).toUpperCase()}${nonce(4, ALNUM)}`;
  const list: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  const ins = ctx.db.prepare("INSERT INTO vouchers (goods_id, code, state, batch, created_at) VALUES (?, ?, 'new', ?, ?)");
  let guard = 0;
  while (list.length < n && guard < n * 30) {
    guard++;
    const code = tidy(mint(prefix));
    if (list.includes(code)) continue;
    list.push(code);
    stmts.push(ins.bind(goodsId, code, batch, ctx.now));
  }
  await ctx.db.batch(stmts);
  await report(ctx, `[兑换码] 商品 ${goodsId} 生成 ${list.length} 枚，批次 ${batch}`, "voucher.mint");
  return { count: list.length, batch, list };
}

/** 导入管理员粘贴的码表；重复与无效的会被跳过并回报数量。 */
export async function ingest(ctx: Ctx, goodsId: number, text: string): Promise<{ added: number; dup: number; bad: number }> {
  const lines = (text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const styled = lines.map(tidy).filter((c) => c.length >= 7);
  const bad = lines.length - styled.length;
  const uniq = [...new Set(styled)];
  if (!uniq.length) return { added: 0, dup: styled.length - uniq.length, bad };
  const marks = uniq.map(() => "?").join(",");
  const hit = await ctx.db.prepare(`SELECT code FROM vouchers WHERE code IN (${marks})`).bind(...uniq).all<{ code: string }>();
  const taken = new Set(hit.results.map((r) => r.code));
  const freshList = uniq.filter((c) => !taken.has(c));
  const batch = `I${ctx.now.toString(36).toUpperCase()}${nonce(4, ALNUM)}`;
  const ins = ctx.db.prepare("INSERT INTO vouchers (goods_id, code, state, batch, created_at) VALUES (?, ?, 'new', ?, ?)");
  for (let i = 0; i < freshList.length; i += 100) {
    await ctx.db.batch(freshList.slice(i, i + 100).map((c) => ins.bind(goodsId, c, batch, ctx.now)));
  }
  await report(ctx, `[兑换码] 商品 ${goodsId} 导入 ${freshList.length} 枚（重复 ${taken.size} 枚，格式无效 ${bad} 行）`, "voucher.import");
  return { added: freshList.length, dup: taken.size, bad };
}

export async function browse(db: D1Database, goodsId: number, state: VoucherState | "all", page: number, size = 10): Promise<{ rows: Voucher[]; total: number }> {
  const cond = state === "all" ? "" : "AND state = ?";
  const args: Array<string | number> = state === "all" ? [goodsId] : [goodsId, state];
  const total = (await db.prepare(`SELECT COUNT(*) AS n FROM vouchers WHERE goods_id = ? ${cond}`).bind(...args).first<{ n: number }>())?.n ?? 0;
  const r = await db
    .prepare(`SELECT id,goods_id,code,state,batch,uid,order_id,used_at,created_at FROM vouchers WHERE goods_id = ? ${cond} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...args, size, (page - 1) * size)
    .all<Voucher>();
  return { rows: r.results, total };
}

export async function dump(db: D1Database, goodsId: number, state: VoucherState = "new"): Promise<string[]> {
  const r = await db.prepare("SELECT code FROM vouchers WHERE goods_id = ? AND state = ? ORDER BY id ASC").bind(goodsId, state).all<{ code: string }>();
  return r.results.map((x) => x.code);
}

/** 整批作废（只影响未使用的）。 */
export async function halt(ctx: Ctx, goodsId: number, batch: string): Promise<number> {
  const r = await ctx.db
    .prepare("UPDATE vouchers SET state = 'off' WHERE goods_id = ? AND batch = ? AND state = 'new' RETURNING id")
    .bind(goodsId, batch)
    .all<{ id: number }>();
  await report(ctx, `[兑换码] 批次 ${batch} 已作废 ${r.results.length} 枚`, "voucher.halt");
  return r.results.length;
}

/** 单枚删除，仅限未使用的，避免抹掉核销凭据。 */
export async function erase(ctx: Ctx, id: number): Promise<boolean> {
  const r = await ctx.db.prepare("DELETE FROM vouchers WHERE id = ? AND state = 'new' RETURNING id").bind(id).first<{ id: number }>();
  return !!r;
}

export async function fresh(db: D1Database, goodsId: number): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM vouchers WHERE goods_id = ? AND state = 'new'").bind(goodsId).first<{ n: number }>())?.n ?? 0;
}

export interface Spend {
  ok: boolean;
  /** 失败原因，直接展示给用户；措辞刻意含糊以免泄露他人使用情况 */
  why?: string;
  /** 码已核销，但发货暂未完成；不能让前台误报「已经发货」。 */
  pending?: boolean;
  order?: Order;
}

/**
 * 「谁在试兑」留痕：只记 uid 与拒绝原因，绝不记提交上来的码 —— 否则日志里会攒出一批候选码。
 * 每人每小时最多一条（超限时 allow 自己会再补一行 limit），不然爆破正好能把 logs 写成刷量放大器。
 * 网页侧不需要它：shop.redeem 已经按来源 IP 记 web.redeem_fail。
 */
async function logTry(ctx: Ctx, uid: number, why: string): Promise<void> {
  if (uid <= 0) return;
  if (!(await allow(ctx.db, "redeemfail", uid, 1, 3600))) return;
  await note(ctx, `${uid} 试兑未通过：${why}`, "tg.redeem_fail");
}

/**
 * 核销一枚兑换码。
 * goodsId 由界面状态带入，SQL 里同时锁 code + goods_id + state，三者缺一不可。
 * ticket/key 是给网页兑换开的口子：网页买家没有 TG，订单也要挂一张领取页；
 * key 换成来源 IP，否则 uid 恒为 0 会让所有网页买家共用一个 8 次/分钟的桶。
 */
export async function spend(ctx: Ctx, uid: number, goodsId: number, input: string, ticket = "", key: number | string = uid): Promise<Spend> {
  if (!(await allow(ctx.db, "spend", key, 8, 60))) return { ok: false, why: "操作太频繁，请稍后再试。" };
  const code = tidy(input);
  if (code.length < 7) return { ok: false, why: "兑换码格式不对，正确形式类似 XXXX-XXXX-XXX。" };

  const good = await one(ctx.db, goodsId);
  if (!good || good.state !== "live") return { ok: false, why: "这个商品已经下架了，请联系客服。" };
  // 卡池空的时候先把码留给客户，别让人白烧一枚；真被并发抢空仍由 ship() 兜底
  if ((await stock(ctx.db, good)) === 0) return { ok: false, why: "这个商品暂时没货了，请联系客服补货后再来兑。" };

  const got = await ctx.db
    .prepare("UPDATE vouchers SET state = 'used', uid = ?, used_at = ? WHERE code = ? AND goods_id = ? AND state = 'new' RETURNING id, goods_id, code")
    .bind(uid, ctx.now, code, goodsId)
    .first<{ id: number; goods_id: number; code: string }>();

  if (!got) {
    const probe = await ctx.db.prepare("SELECT goods_id, state FROM vouchers WHERE code = ?").bind(code).first<{ goods_id: number; state: VoucherState }>();
    const why = !probe
      ? "兑换码无效，请核对后重试。"
      : probe.goods_id !== goodsId
        ? "这枚码属于其它商品，本商品无法使用。"
        : probe.state === "used"
          ? "这枚码已经被使用过了。"
          : "这枚码已作废，请联系客服。";
    await logTry(ctx, uid, why);
    return { ok: false, why };
  }

  const order = await open(ctx, uid, good, "code", "code", ticket);
  if (!order) {
    await ctx.db.prepare("UPDATE vouchers SET state = 'new', uid = NULL, used_at = NULL WHERE id = ?").bind(got.id).run();
    return { ok: false, why: "系统繁忙，请稍后重试。" };
  }

  const paid = await settle(ctx.db, order.order_no, ctx.now);
  if (!paid) {
    await report(ctx, `[异常] 商品 ${good.id} 的兑换订单 ${order.order_no} 未能置为已支付`, "voucher.settle");
    return { ok: false, why: "兑换失败，请稍后重试或联系客服。" };
  }
  await ctx.db.prepare("UPDATE vouchers SET order_id = ? WHERE id = ?").bind(paid.id, got.id).run();

  const res = await ship(ctx, paid, good);
  if (!res.ok) {
    await report(ctx, `[兑换待处理] 商品 ${good.id} 的订单 ${paid.order_no} 已核销但发货未完成：${res.reason ?? ""}`, "voucher.ship_pending");
  } else {
    await finish(ctx.db, paid.id, ctx.now).catch(() => {});
  }
  await note(
    ctx,
    `[兑换成功]\n商品：${good.title}\n用户：${uid > 0 ? uid : "网页兑换（无 TG，货在领取页）"}${good.price > 0 ? `（标价 ¥${good.price}，未收款）` : ""}\n订单：${paid.order_no}`,
    "voucher.spent",
  );
  return { ok: true, pending: !res.ok, order: paid };
}
