/**
 * 支付回调（入站）。
 *
 * 这里有三条硬规则：
 *   1. 通道由 URL 决定（/hook/:code），验签只用这一条通道的密钥。
 *   2. 订单绑定的 provider 必须等于回调所在通道，否则视为伪造。
 *   3. 金额按「分」取整比对，不以浮点容差放行；USDT 在没有单号时按金额匹配，
 *      但要求该金额只对应唯一一张待支付单，多张同价一律拒绝自动入账，转人工。
 *
 * 幂等：settle() 是单条 `UPDATE … WHERE state='open'`，重复回调只会有一次拿到行。
 */
import type { Ctx, Order, Provider } from "../model.ts";
import { allow, report } from "../kernel/persist.ts";
import { one } from "./catalog.ts";
import { byId, byNo, settle } from "./order.ts";
import { ship } from "./fulfill.ts";
import { lookup, money, verifier } from "./billing.ts";

export interface Receipt {
  body: string;
  status: number;
  note: string;
}

const OK: Receipt = { body: "success", status: 200, note: "ok" };
const no = (status: number, note: string): Receipt => ({ body: "fail", status, note });

/** 上游要求回执字面量 success 才会停止重推，这个字符串不能改。 */
function want(v: unknown): string {
  return String(v ?? "").trim();
}

async function guarded(ctx: Ctx, code: string): Promise<boolean> {
  return allow(ctx.db, "hook", code, 120, 60);
}

/** 已确认收到钱之后的统一动作：抢占订单状态 → 发货。前台「重新核对」也走这里。 */
export async function deliver(ctx: Ctx, p: Provider, order: Order): Promise<Receipt> {
  const good = await one(ctx.db, order.goods_id);
  const paid = await settle(ctx.db, order.order_no, ctx.now);
  if (!paid) {
    // 已经处理过（重复回调 / 已核销 / 已超时后又被手动放行）都算幂等成功
    const seen = await byNo(ctx.db, order.order_no);
    if (seen && seen.state !== "open") return OK;
    return no(400, "settle_lost");
  }
  const res = await ship(ctx, paid, good);
  if (!res.ok) {
    await report(ctx, `[已支付未发货] 订单 ${paid.order_no}（通道 ${p.code}）：${res.reason ?? ""}\n请到后台「订单」页人工处理。`, "hook.pending");
  }
  return OK;
}

/** 易支付 / 柠檬系回调（表单或 JSON 都可能）。 */
export async function notify(ctx: Ctx, code: string, raw: Record<string, unknown>): Promise<Receipt> {
  if (!(await guarded(ctx, code))) return no(429, "rate_limited");
  const p = await lookup(ctx.db, code);
  if (!p) return no(404, "unknown_channel");

  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) params[k] = typeof v === "object" && v !== null ? JSON.stringify(v) : want(v);

  const no_ = want(params.out_trade_no);
  if (!no_) return no(400, "missing_order_no");
  const order = await byNo(ctx.db, no_);
  if (!order) return no(404, "order_not_found");
  if (order.provider !== p.code) return no(400, "channel_mismatch");

  if (!(await verifier(p)(params))) {
    await report(ctx, `[回调拒绝] 通道 ${p.code} 订单 ${no_} 签名不匹配，来源可能是伪造请求`, "hook.bad_sign");
    return no(403, "bad_sign");
  }

  const paid = params.money ?? params.total_amount ?? params.amount;
  if (paid !== undefined && paid !== "") {
    const got = Number(paid);
    if (!Number.isFinite(got) || Math.round(got * 100) !== Math.round(order.amount * 100)) {
      await report(ctx, `[回调拒绝] 订单 ${no_} 金额不符：回调 ${paid}，应收 ${money(order.amount)}`, "hook.bad_money");
      return no(400, "amount_mismatch");
    }
  }

  const trade = want(params.trade_no);
  if (trade) await ctx.db.prepare("INSERT OR IGNORE into receipts (order_id, provider, trade_no, at) VALUES (?, ?, ?, ?)").bind(order.id, p.code, trade, ctx.now).run();
  return deliver(ctx, p, order);
}

/** USDT 回调：字段名固定，且可能不带商户单号，需要按金额兜底。 */
export async function coin(ctx: Ctx, code: string, raw: Record<string, unknown>): Promise<Receipt> {
  if (!(await guarded(ctx, code))) return no(429, "rate_limited");
  const p = await lookup(ctx.db, code);
  if (!p) return no(404, "unknown_channel");

  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) params[k] = want(v);

  for (const f of ["amount", "merchantId", "to", "transactionId", "sign"]) if (!params[f]) return no(400, `missing_${f}`);
  if (params.merchantId !== want(p.pid)) return no(403, "bad_merchant");
  if (params.to.toLowerCase() !== want(p.watch_addr).toLowerCase()) return no(403, "bad_address");
  if (!(await verifier(p)(params))) return no(403, "bad_sign");

  const txid = params.transactionId;
  const dup = await ctx.db.prepare("SELECT order_no FROM txs WHERE txid = ?").bind(txid).first<{ order_no: string }>();
  if (dup) return OK; // 同一笔链上交易重推，直接回执

  const amount = Number(params.amount);
  if (!Number.isFinite(amount) || amount <= 0) return no(400, "bad_amount");

  let order: Order | null = null;
  const claimed = want(params.orderNo || params.out_trade_no);
  if (claimed) {
    order = await byNo(ctx.db, claimed);
    if (order && order.provider !== p.code) return no(400, "channel_mismatch");
  } else {
    // 没有单号时按金额匹配，但同价多单不可猜测
    const cands = await ctx.db
      .prepare("SELECT id FROM orders WHERE provider = ? AND state = 'open' AND ROUND(amount * 100) = ROUND(? * 100) ORDER BY id DESC LIMIT 3")
      .bind(p.code, amount)
      .all<{ id: number }>();
    if (cands.results.length !== 1) {
      await report(ctx, `[USDT 待人工] 金额 ${amount} 匹配到 ${cands.results.length} 张待支付单，未自动入账（交易 ${txid}）`, "hook.usdt_ambiguous");
      return no(400, cands.results.length ? "ambiguous_order" : "no_matching_order");
    }
    order = await byId(ctx.db, cands.results[0].id);
  }
  if (!order) return no(404, "order_not_found");

  await ctx.db.prepare("INSERT OR IGNORE INTO txs (txid, order_no, from_addr, amount, at) VALUES (?, ?, ?, ?, ?)").bind(txid, order.order_no, params.from ?? "", amount, ctx.now).run();
  return deliver(ctx, p, order);
}
