/**
 * 收银台（用户侧下单与核对）。
 *
 * 三步：选通道 f.pick → 阅读须知 f.note → 出单 f.buy
 * 出单后不信任回调一定送达，随时可以用 f.ck 主动查单；查单只问这张订单绑定的通道。
 */
import type { Ctx } from "../model.ts";
import { href, grid, line, rewrite, tap } from "../kernel/telegram.ts";
import { allow, report } from "../kernel/persist.ts";
import { expireAfter, noticeOn, noticeSlotOf, noticeText, payPerRow } from "../kernel/prefs.ts";
import { WRAP, book, choices, money, onAir, probe } from "../trade/billing.ts";
import type { Booked } from "../trade/billing.ts";
import { byId, close, open, overdue } from "../trade/order.ts";
import { deliver } from "../trade/gateway.ts";
import { ship } from "../trade/fulfill.ts";
import { one } from "../trade/catalog.ts";

const back = (gid: number) => line(tap("⬅️ 换个方式", `f.pick.${gid}`), tap("🏠 首页", "f.home"));


export async function pick(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g || g.state !== "live") {
    await rewrite(ctx, uid, "这件商品已经下架了。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  if (g.pay === "code") {
    await rewrite(ctx, uid, `「${g.title}」只用兑换码发放，不支持付款。`, [line(tap("🎟️ 输入兑换码", `f.code.${g.id}`)), line(tap("🏠 首页", "f.home"))]);
    return;
  }
  const list = await choices(ctx, g);
  if (!list.length) {
    await rewrite(ctx, uid, "支付通道暂时都不可用，请稍后再试或联系在线客服。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  const per = await payPerRow(ctx.db);
  const rows: Array<ReturnType<typeof line>> = [
    ...grid(
      list.map((p) => tap(`${p.label} ¥${money(g.price)}`, `f.note.${g.id}.${p.code}`)),
      per,
    ),
    line(tap("🎟️ 我有兑换码", `f.code.${g.id}`)),
    line(tap("⬅️ 返回详情", `f.good.${g.id}`), tap("🏠 首页", "f.home")),
  ];
  await rewrite(ctx, uid, `💳 结算「${g.title}」\n应付 ¥${money(g.price)}\n\n请选择支付方式。`, rows);
}

/** 付款须知页，后台关掉开关就直接进入出单。 */
export async function note(ctx: Ctx, uid: number, gid: number, code: string): Promise<void> {
  const [g, list] = await Promise.all([one(ctx.db, gid), onAir(ctx.db)]);
  const p = list.find((x) => x.code === code);
  if (!g || !p) {
    await rewrite(ctx, uid, "该支付方式暂不可用，请重新选择。", [line(tap("⬅️ 重新选择", `f.pick.${gid}`))]);
    return;
  }
  if (!(await noticeOn(ctx.db, p.code))) {
    await buy(ctx, uid, gid, code);
    return;
  }
  const text = await noticeText(ctx.db, noticeSlotOf(p.code, p.kind));
  await rewrite(ctx, uid, `${text}\n\n———\n商品：${g.title}｜应付 ¥${money(g.price)}`, [
    line(tap("✅ 我已了解，去付款", `f.buy.${gid}.${p.code}`)),
    line(tap("⬅️ 重新选择", `f.pick.${gid}`), tap("🏠 首页", "f.home")),
  ]);
}

/** 建单 + 生成收银台链接。 */
export async function buy(ctx: Ctx, uid: number, gid: number, code: string): Promise<void> {
  if (!(await allow(ctx.db, "buy", uid, 8, 60))) {
    await rewrite(ctx, uid, "下单太频繁了，稍等一分钟再试。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  const g = await one(ctx.db, gid);
  const p = (await onAir(ctx.db)).find((x) => x.code === code);
  if (!g || !p) {
    await rewrite(ctx, uid, "商品或支付方式已失效，请重新选择。", [line(tap("⬅️ 重新选择", `f.pick.${gid}`))]);
    return;
  }
  const order = await open(ctx, uid, g, p.code, "pay");
  if (!order) {
    await rewrite(ctx, uid, "创建订单失败，请稍后重试。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  let linked: Booked;
  try {
    linked = await book(ctx, order, g, p);
  } catch (e) {
    await close(ctx.db, order.id, uid);
    await report(ctx, `[下单失败] 订单 ${order.order_no} 组装支付链接出错：${(e as Error).message}`, "pay.build_failed");
    await rewrite(ctx, uid, "支付链接生成失败，已通知管理员，请稍后重试。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }

  const secs = await expireAfter(ctx, p.code);
  const mins = Math.max(1, Math.round(secs / 60));
  const rows = [
    line(href("🔗 打开付款页面", linked.short)),
    ...(p.slug_mode === WRAP.qr && linked.key ? [line(href("🖼️ 扫码付款（二维码）", `${ctx.base}/qr.png?s=${linked.key}`))] : []),
    line(tap("🔄 我已支付，重新核对", `f.ck.${order.id}`), tap("❌ 关闭订单", `f.ask_no.${order.id}`)),
  ];
  await rewrite(
    ctx,
    uid,
    `🧾 订单 ${order.order_no}\n\n商品：${g.title}\n应付：¥${money(g.price)}\n方式：${p.label}\n有效期：${mins} 分钟\n\n点上面的按钮付款，付完不要立刻关页面；到账后系统会自动发货，你也可以随时点「重新核对」。`,
    rows,
  );
  await report(ctx, `[新订单] ${g.title} ¥${money(g.price)}\n用户 ${uid}｜通道 ${p.code}\n${order.order_no}`, "pay.open");
}

/** 二次确认关闭订单，避免误点。 */
export async function askCancel(ctx: Ctx, uid: number, oid: number): Promise<void> {
  await rewrite(ctx, uid, "确定要关闭这笔订单吗？关闭后需要重新下单。", [line(tap("✅ 确定关闭", `f.no.${oid}`), tap("↩️ 继续等待", `f.ck.${oid}`))]);
}

export async function cancel(ctx: Ctx, uid: number, oid: number): Promise<void> {
  const o = await byId(ctx.db, oid);
  if (!o || o.uid !== uid) {
    await rewrite(ctx, uid, "找不到这笔订单。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  if (o.state !== "open") {
    await rewrite(ctx, uid, `订单 ${o.order_no} 当前状态是${label2(o.state)}，无法关闭。`, [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  await close(ctx.db, oid, uid);
  await rewrite(ctx, uid, `已关闭订单 ${o.order_no}。如果钱已经付出去了，联系在线客服帮你查。`, [line(tap("🛍️ 继续选购", "f.home"))]);
}

const STATE_ZH: Record<string, string> = { open: "待支付", paid: "已支付待发货", done: "已完成", dead: "已关闭" };
const label2 = (s: string): string => STATE_ZH[s] ?? s;

/**
 * 重新核对：查询绑定通道并补发货。
 * 即使回调丢失，只要上游确认已付款就会补发货。
 */
export async function recheck(ctx: Ctx, uid: number, oid: number): Promise<void> {
  const o = await byId(ctx.db, oid);
  if (!o || o.uid !== uid) {
    await rewrite(ctx, uid, "找不到这笔订单。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  if (o.state === "done") {
    await rewrite(ctx, uid, "这笔订单已经完成，卡密/入群链接请往上翻聊天记录。", [line(tap("🛍️ 继续选购", "f.home"))]);
    return;
  }
  if (o.state === "dead") {
    await rewrite(ctx, uid, "这笔订单已关闭。如果确实付款了，把付款凭证发给在线客服补发。", [line(tap("🛍️ 重新选购", "f.home"))]);
    return;
  }

  const g = await one(ctx.db, o.goods_id);
  if (o.state === "paid") {
    const res = await ship(ctx, o, g);
    await rewrite(
      ctx,
      uid,
      res.ok ? "已经补发成功，请查看上面的消息。" : `款项已到账，但发货还没完成：${res.reason ?? ""}\n管理员已收到提醒，会人工处理。`,
      [line(tap("🏠 首页", "f.home"))],
    );
    return;
  }

  if (await overdue(ctx, o)) {
    await close(ctx.db, oid, uid);
    await rewrite(ctx, uid, "这笔订单已超过支付时限并关闭。需要的话重新下单。", [line(tap("🛍️ 重新选购", "f.home"))]);
    return;
  }

  const p = (await onAir(ctx.db)).find((x) => x.code === o.provider);
  const paid = p ? await probe(ctx, p, o.order_no) : false;
  if (paid) {
    if (p) await deliver(ctx, p, o);
    return;
  }
  await rewrite(ctx, uid, "还没有查到这笔款项到账。USDT 请确认已上链，人民币请确认按页面金额一次付清。\n再等 1–3 分钟后可以重新核对。", [
    line(tap("🔄 再核对一次", `f.ck.${oid}`), tap("❌ 关闭订单", `f.ask_no.${oid}`)),
  ]);
}
