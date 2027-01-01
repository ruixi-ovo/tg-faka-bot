/**
 * 前台动作路由。
 *
 * 只做三件事：解析 f.* 回调、把控制权交给对应模块、处理「等用户发一段文本」的会话态。
 * 兑换码是文本输入（粘贴比在按钮里逐字符敲方便），所以用 sessions 表记住
 * 「这个人正在为哪件商品兑码」，下一条私聊文本按码处理。
 */
import type { Ctx, TgMessage } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { sessDrop, sessGet, sessSet } from "../kernel/persist.ts";
import { one } from "../trade/catalog.ts";
import { claim } from "../trade/lottery.ts";
import { ship } from "../trade/fulfill.ts";
import { latestPaid } from "../trade/order.ts";
import { spend, tidy } from "../trade/voucher.ts";
import { detail, help, home, orders } from "./browse.ts";
import { askCancel, buy, cancel, note, pick, recheck } from "./paywall.ts";

const SESSION = "redeem";

export async function route(ctx: Ctx, uid: number, data: string): Promise<void> {
  const p = data.split(".");
  const num = (i: number) => Number.parseInt(p[i] ?? "", 10) || 0;
  switch (p[1]) {
    case "home":
      return home(ctx, uid, num(2) || 1);
    case "good":
      return detail(ctx, uid, num(2));
    case "pick":
      return pick(ctx, uid, num(2));
    case "note":
      return note(ctx, uid, num(2), p[3] ?? "");
    case "buy":
      return buy(ctx, uid, num(2), p[3] ?? "");
    case "ck":
      return recheck(ctx, uid, num(2));
    case "ask_no":
      return askCancel(ctx, uid, num(2));
    case "no":
      return cancel(ctx, uid, num(2));
    case "mine":
      return orders(ctx, uid);
    case "help":
      return help(ctx, uid);
    case "code":
      return askCode(ctx, uid, num(2));
    default:
      await rewrite(ctx, uid, "这个按钮已经失效了，重新打开首页试试。", [line(tap("🏠 首页", "f.home"))]);
  }
}

/** 进入「等待兑码文本」状态。 */
export async function askCode(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g || g.state !== "live") {
    await rewrite(ctx, uid, "这件商品已经下架了。", [line(tap("🏠 首页", "f.home"))]);
    return;
  }
  if (g.pay === "pay") {
    await rewrite(ctx, uid, `「${g.title}」不支持兑换码，请直接付款。`, [line(tap("💰 去支付", `f.pick.${g.id}`))]);
    return;
  }
  await sessSet(ctx.db, uid, SESSION, gid);
  await rewrite(
    ctx,
    uid,
    `🎟️ 兑换「${g.title}」\n\n把兑换码直接发给我就行，形如 XXXX-XXXX-XXX。\n\n注意：每款商品的兑换码只能兑自己的商品，不能混用；一枚码只能用一次。\n发 /cancel 可以取消。`,
    [line(tap("⬅️ 返回详情", `f.good.${g.id}`), tap("🏠 首页", "f.home"))],
  );
}

/** 用户发文本：先看在不在兑码流程里，否则当命令处理。返回 true 表示已消费。 */
export async function text(ctx: Ctx, msg: TgMessage): Promise<boolean> {
  const uid = msg.from?.id ?? msg.chat.id;
  const raw = (msg.text ?? "").trim();
  if (!raw) return false;

  const cmd = raw.split(/\s+/)[0].toLowerCase().replace(/@[\w]+$/, "");
  if (cmd === "/cancel") {
    if (await sessGet<number>(ctx.db, uid, SESSION)) {
      await sessDrop(ctx.db, uid, SESSION);
      await rewrite(ctx, uid, "已取消，兑换码没有被使用。", [line(tap("🏠 首页", "f.home"))]);
      return true;
    }
    return false;
  }

  const gid = await sessGet<number>(ctx.db, uid, SESSION);
  if (typeof gid === "number" && gid > 0) {
    await sessDrop(ctx.db, uid, SESSION);
    const res = await spend(ctx, uid, gid, raw);
    if (res.ok) {
      await rewrite(ctx, uid, res.pending ? "✅ 兑换码已核销，但发货暂时没完成。请稍后发 /start 重试，订单不会丢。" : "✅ 兑换成功，发货结果已经发给你了（往上翻一条消息）。", [line(tap("🛍️ 继续选购", "f.home"))]);
    } else {
      await rewrite(ctx, uid, `❌ ${res.why ?? "兑换失败"}`, [line(tap("🎟️ 再试一次", `f.code.${gid}`)), line(tap("🏠 首页", "f.home"))]);
    }
    return true;
  }

  if (cmd === "/start") {
    // 群抽奖里「没私聊过机器人就发不出货」的人，第一次私聊就是在这一步把奖补上
    await claim(ctx, uid);
    const paid = await latestPaid(ctx.db, uid);
    if (paid) {
      const good = await one(ctx.db, paid.goods_id);
      const res = await ship(ctx, paid, good);
      if (res.ok) {
        await rewrite(ctx, uid, "✅ 已把之前到账但没发出的订单补发给你了。", [line(tap("🏪 继续选购", "f.home"))]).catch(() => {});
        return true;
      }
    }
    await home(ctx, uid);
    return true;
  }
  if (cmd === "/help") {
    await help(ctx, uid);
    return true;
  }
  if (cmd === "/my" || cmd === "/orders") {
    await orders(ctx, uid);
    return true;
  }
  if (cmd === "/shop" || cmd === "/menu") {
    await home(ctx, uid);
    return true;
  }
  return false;
}
