/**
 * 前台浏览页（用户侧）。
 *
 * 回调路径统一用 f. 前缀和点分参数，
 * 单条 callback_data 控制在 64 字节内，所以只传 id 不传任何文本。
 */
import type { Ctx, Order } from "../model.ts";
import { href, line, rewrite, rewritePic, tap, grid } from "../kernel/telegram.ts";
import { front, label, support } from "../kernel/prefs.ts";
import { every, live, one, stock } from "../trade/catalog.ts";
import { mine } from "../trade/order.ts";
import { fresh } from "../trade/voucher.ts";

export const STATE_ZH: Record<Order["state"], string> = { open: "待支付", paid: "待发货", done: "已完成", dead: "已关闭" };

const stamp = (t: number | null): string => (t ? new Date((t + 8 * 3600) * 1000).toISOString().slice(5, 16).replace("T", " ") : "-");

/** 首页：封面图 + 商品按钮网格 + 翻页。 */
export async function home(ctx: Ctx, uid: number, page = 1): Promise<void> {
  const [f, all] = await Promise.all([front(ctx.db), live(ctx.db)]);
  const per = 8;
  const pages = Math.max(1, Math.ceil(all.length / per));
  const at = Math.min(Math.max(1, page), pages);
  const slice = all.slice((at - 1) * per, at * per);

  const rows = grid(slice.map((g) => tap(label(f.fmt, { title: g.title, price: g.price }), `f.good.${g.id}`)), f.perRow);
  if (pages > 1) {
    rows.push(line(tap(`◀️ 上一页 ${at}/${pages}`, `f.home.${at - 1}`), tap("下一页 ▶️", `f.home.${at + 1}`)));
  }
  rows.push(line(tap("📦 我的订单", "f.mine"), tap("💬 在线客服", "f.help")));

  const body = all.length
    ? `🏪 ${f.title}\n\n${f.intro}\n\n共 ${all.length} 件在售，点下面的按钮看详情。`
    : `🏪 ${f.title}\n\n${f.intro}\n\n店长还没上架商品，稍后再来看看。`;

  if (f.cover) await rewritePic(ctx, uid, f.cover, body, rows);
  else await rewrite(ctx, uid, body, rows);
}

/** 商品详情：介绍 + 卡池余量 + 购买/兑换入口。 */
export async function detail(ctx: Ctx, uid: number, id: number): Promise<void> {
  const g = await one(ctx.db, id);
  if (!g || g.state !== "live") {
    await rewrite(ctx, uid, "这件商品已经下架了。", [line(tap("⬅️ 回到首页", "f.home"))]);
    return;
  }
  const left = await stock(ctx.db, g);
  const rows: Array<ReturnType<typeof line>> = [];
  const canPay = g.pay === "pay" || g.pay === "both";
  const canCode = g.pay === "code" || g.pay === "both";

  if (canPay) rows.push(line(tap(`💰 立即购买 ¥${g.price}`, `f.pick.${g.id}`)));
  if (canCode) {
    const n = await fresh(ctx.db, g.id);
    rows.push(line(tap(n > 0 ? "🎟️ 使用兑换码" : "🎟️ 兑换码入口（暂无可用码）", `f.code.${g.id}`)));
  }
  const sup = await support(ctx.db);
  const tail: ReturnType<typeof line> = sup ? line(tap("⬅️ 返回", "f.home"), href("💬 客服", sup)) : line(tap("⬅️ 返回", "f.home"));
  rows.push(tail);

  const bits = [`🛍️ ${g.title}`, `价格：¥${g.price}`];
  if (left !== null) bits.push(`库存：${left} 份`);
  if (g.detail) bits.push("", g.detail.slice(0, 600));
  const body = bits.join("\n");

  if (g.cover) await rewritePic(ctx, uid, g.cover, body, rows);
  else await rewrite(ctx, uid, body, rows);
}

/** 我的订单：最近 10 笔，待支付的可直接去核对。 */
export async function orders(ctx: Ctx, uid: number): Promise<void> {
  const list = await mine(ctx.db, uid, 10);
  if (!list.length) {
    await rewrite(ctx, uid, "你还没有订单。", [line(tap("⬅️ 回到首页", "f.home"))]);
    return;
  }
  const goods = await every(ctx.db);
  const name = new Map(goods.map((g) => [g.id, g.title] as const));
  const rows: Array<ReturnType<typeof line>> = [];
  const body = list
    .map((o) => {
      const head = `${STATE_ZH[o.state]}｜${name.get(o.goods_id) ?? "(商品已删除)"}｜¥${o.amount}`;
      if (o.state === "open") rows.push(line(tap(`🔄 核对 ${o.order_no.slice(-4)}`, `f.ck.${o.id}`), tap("❌ 关闭", `f.no.${o.id}`)));
      return `${head}\n单号 ${o.order_no}｜${stamp(o.created_at)}`;
    })
    .join("\n\n");
  rows.push(line(tap("⬅️ 回到首页", "f.home")));
  await rewrite(ctx, uid, `📦 你的最近订单\n\n${body}`, rows);
}

/** 客服页：后台没配客服时给出说明，避免出现死按钮。 */
export async function help(ctx: Ctx, uid: number): Promise<void> {
  const sup = await support(ctx.db);
  const rows = [line(tap("⬅️ 回到首页", "f.home"))];
  if (!sup) {
    await rewrite(ctx, uid, "店主还没有留客服联系方式，订单问题请直接在本对话里说明。", rows);
    return;
  }
  if (/^https?:\/\//.test(sup) || sup.startsWith("t.me/") || sup.startsWith("@")) {
    const url = sup.startsWith("@") ? `https://t.me/${sup.slice(1)}` : sup.startsWith("t.me/") ? `https://${sup}` : sup;
    await rewrite(ctx, uid, "有问题随时找我，点下面的按钮联系在线客服。", [line(href("💬 联系在线客服", url)), ...rows]);
    return;
  }
  await rewrite(ctx, uid, `在线客服：${sup}\n\n下单遇到问题把订单号发过来就行。`, rows);
}
