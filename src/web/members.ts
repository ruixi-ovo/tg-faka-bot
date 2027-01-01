/**
 * 入群事件（chat_member）。
 *
 * 拉群型商品的最后一环：用户点了一次性链接进群，机器人收到 chat_member 后才把订单标记完成，
 * 同时立刻撤销链接，避免这条链接被转发给第二个人。
 *
 * 依赖 webhook 订阅 chat_member（getWebhookInfo 里能看到），没订阅时订单会停在「已收款」，
 * 「自检」页会把这种情况显式提示出来。
 */
import type { Ctx, TgChatMember } from "../model.ts";
import { report } from "../kernel/persist.ts";
import { byId } from "../trade/order.ts";
import { seal } from "../trade/fulfill.ts";

/** 算「已经在群里」的状态。restricted 也算，因为群开了限制但仍算加入。 */
const JOINED = new Set(["member", "administrator", "creator", "restricted"]);

interface Live {
  id: number;
  order_id: number;
  uid: number;
  group_id: string;
  link: string;
  expires_at: number;
  ostate: string;
  order_no: string;
  title: string | null;
}

const COLS = "i.id,i.order_id,i.uid,i.group_id,i.link,i.expires_at,o.state AS ostate,o.order_no,g.title";

/** 同一个用户可能有多条未作废链接（重发过），按 id 取最新的一条。 */
async function liveFor(ctx: Ctx, uid: number, chatId: number, username: string, link: string): Promise<Live[]> {
  const r = await ctx.db
    .prepare(
      // 第二条分支是给网页订单开的：这类邀请记录 uid 写死 0，只有事件里的一次性链接能认领它
      `SELECT ${COLS} FROM invites i
       JOIN orders o ON o.id = i.order_id
       LEFT JOIN goods g ON g.id = o.goods_id
       WHERE i.dead = 0 AND (i.uid = ? OR (? <> '' AND i.link = ?)) AND (i.group_id = ? OR (i.group_id <> '' AND ? <> '' AND i.group_id = ?) OR (? <> '' AND i.link = ?))
       ORDER BY i.id DESC LIMIT 3`,
    )
    .bind(uid, link, link, String(chatId), username, username, link, link)
    .all<Live>();
  return r.results;
}

export async function member(ctx: Ctx, ev: TgChatMember): Promise<void> {
  const uid = ev.new_chat_member?.user?.id;
  if (!uid) return;
  const status = ev.new_chat_member?.status ?? "";
  const link = ev.invite_link?.invite_link ?? "";

  if (!JOINED.has(status)) return;

  const rows = await liveFor(ctx, uid, ev.chat.id, ev.chat.username ? `@${ev.chat.username}` : "", link);
  // 链接对得上就锁它，对不上退而取这个用户最新的一条待入群记录
  const hit = rows.find((x) => link && x.link === link) ?? rows[0];
  if (!hit) return;

  const claimed = await ctx.db.prepare("UPDATE invites SET dead = 1 WHERE id = ? AND dead = 0 RETURNING id").bind(hit.id).first<{ id: number }>();
  if (!claimed) return; // 重复推送或并发，已经有别的请求在处理

  await revoke(ctx, hit.group_id, hit.link);

  const order = await byId(ctx.db, hit.order_id);
  const title = hit.title ?? "商品";
  if (!order) {
    await report(ctx, `[入群·订单缺失] 用户 ${uid} 进入了 ${hit.group_id}，但邀请 ${hit.id} 对应的订单不存在`, "member.orphan");
    return;
  }
  if (order.state === "done") {
    await report(ctx, `[入群] 订单 ${order.order_no} 此前已完成，链接已补撤销`, "member.late");
    return;
  }
  if (order.state !== "paid") {
    await report(ctx, `[需人工] 用户 ${uid} 已入群，但订单 ${order.order_no} 状态是 ${order.state}（超时关闭后仍进了群）\n请确认是否要人工补单或移出群组。`, "member.dead_order");
    await ctx.bot
      .say(uid, `你已进入群组，但这笔订单（${order.order_no}）在系统里已超时关闭。\n如果确实付过款，把订单号发给在线客服，我们会人工确认。`)
      .catch(() => {});
    return;
  }

  await seal(ctx, order, title);
  await report(ctx, `[入群完成]\n商品：${title}\n用户：${uid}\n订单：${order.order_no}\n链接已撤销`, "member.done");
}

/**
 * 定时清理过期链接。
 *
 * 只撤销不通知是错的：链接过期时订单还停在「已收款」，用户以为付款没生效，
 * 站长也看不出问题，所以这里给一次「重新核对」的出口，并在留痕里聚合提醒。
 */
export async function prune(ctx: Ctx, limit = 20): Promise<number> {
  const r = await ctx.db
    .prepare(
      `SELECT ${COLS} FROM invites i
       JOIN orders o ON o.id = i.order_id
       LEFT JOIN goods g ON g.id = o.goods_id
       WHERE i.dead = 0 AND i.expires_at < ? ORDER BY i.id ASC LIMIT ?`,
    )
    .bind(ctx.now, limit)
    .all<Live>();

  let n = 0;
  const pending: string[] = [];
  for (const inv of r.results) {
    const claimed = await ctx.db.prepare("UPDATE invites SET dead = 1 WHERE id = ? AND dead = 0 RETURNING id").bind(inv.id).first<{ id: number }>();
    if (!claimed) continue;
    n++;
    await revoke(ctx, inv.group_id, inv.link);
    if (inv.ostate === "paid") {
      pending.push(inv.order_no);
      // 网页订单没有 TG 会话，只能在领取页看到「链接过期」，站长这边靠下面的留痕提醒
      if (inv.uid > 0) {
        await ctx.bot
          .say(
            inv.uid,
            "你的入群链接已过期，订单还没有完成。\n如果已经完成付款，请联系在线客服报订单号，我们会重新发一条链接。",
          )
          .catch(() => {});
      }
    }
  }
  if (pending.length) await report(ctx, `[链接过期] ${pending.length} 条一次性入群链接已过期并撤销，订单仍待发货：${pending.join(", ")}`, "member.expired");
  return n;
}

async function revoke(ctx: Ctx, groupId: string, link: string): Promise<void> {
  const chat = /^-?\d+$/.test(groupId) ? Number(groupId) : groupId;
  await ctx.bot.killLink(chat, link).catch(() => {});
}
