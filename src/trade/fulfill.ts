/**
 * 发货引擎。
 *
 * 一个入口 ship()，按 goods.mode 分派，调用方（支付回调 / 兑换码核销 / 后台人工放行 / 群抽奖）
 * 共用同一条链路，避免出现「支付走 A 发货、核销走 B 发货」的重复实现。
 *
 * 群邀请链接用 createChatInviteLink(member_limit:1, expire_date:1h) 而不是加人，
 * 机器人不需要把用户直接拉进群，权限要求更低也更可控；
 * 链接落库后由 events/members 在用户真正进群时撤销并把订单收尾。
 */
import type { Ctx, Good, Order } from "../model.ts";
import { note, report } from "../kernel/persist.ts";
import { rewrite } from "../kernel/telegram.ts";
import { finish } from "./order.ts";

export const LINK_TTL = 3600;

/** 从卡密池里原子地领一张：子查询定位 + 单语句更新，不需要重试循环。 */
export async function pull(ctx: Ctx, orderId: number, goodsId: number): Promise<string | null> {
  const r = await ctx.db
    .prepare(
      `UPDATE cards SET order_id = ?, used_at = ?
       WHERE id = (SELECT id FROM cards WHERE goods_id = ? AND order_id IS NULL ORDER BY id ASC LIMIT 1)
       RETURNING secret`,
    )
    .bind(orderId, ctx.now, goodsId)
    .first<{ secret: string }>();
  return r?.secret ?? null;
}

/** 已核销但未收到卡密的订单，重查时要把原卡密再发一次而不是重新领一张。 */
export async function peek(ctx: Ctx, orderId: number): Promise<string | null> {
  const r = await ctx.db.prepare("SELECT secret FROM cards WHERE order_id = ?").bind(orderId).first<{ secret: string }>();
  return r?.secret ?? null;
}

async function tell(ctx: Ctx, uid: number, text: string, quiet = false): Promise<boolean> {
  // 网页订单（uid=0）没有 TG 会话，发货内容由 /r/<ticket> 领取页展示
  if (uid <= 0) return true;
  try {
    await ctx.bot.say(uid, text);
    return true;
  } catch (e) {
    const body = `[投递失败] 用户 ${uid} 收不到消息：${(e as Error).message}\n常见原因：没先 /start、拉黑了机器人、ID 填错`;
    if (quiet) await note(ctx, body, "ship.dm_failed");
    else await report(ctx, body, "ship.dm_failed");
    return false;
  }
}

export interface ShipResult {
  ok: boolean;
  reason?: string;
}

export interface ShipOpt {
  /** 连异常也不逐条 DM 站长（只落库）：抽奖一次成交几单，由调用方汇总一句。成交播报本来就只落库，见下。 */
  quiet?: boolean;
  /** 私信里「付款已确认」那个位置。抽奖发的是白拿的货，不能对人说已收到付款。 */
  word?: string;
}

export async function ship(ctx: Ctx, order: Order, good: Good | null, opt: ShipOpt = {}): Promise<ShipResult> {
  const word = opt.word ?? "付款已确认";
  const say = opt.quiet ? note : report;
  if (!good) {
    await tell(ctx, order.uid, `${word}，但这件商品的配置暂时找不到了，客服会尽快处理。`, opt.quiet);
    await say(ctx, `[配置缺失] 订单 ${order.order_no} 的商品 ${order.goods_id} 不存在`, "ship.no_goods");
    return { ok: false, reason: "商品不存在" };
  }

  if (good.mode === "fixed_card" || good.mode === "card_pool") {
    let secret = "";
    if (good.mode === "fixed_card") {
      secret = (good.fixed_card || "").trim();
      if (!secret) {
        await tell(ctx, order.uid, `${word}：${good.title}\n这件商品的卡密还没配置好，客服会尽快补上。`, opt.quiet);
        await say(ctx, `[待补配置] 订单 ${order.order_no} 的商品 ${good.id} 选了固定卡密但没填内容`, "ship.fixed_empty");
        return { ok: false, reason: "未配置固定卡密" };
      }
    } else {
      // 已占卡但上次私信失败时复用原卡；否则重试会误报缺货并把订单卡在 paid。
      secret = (await peek(ctx, order.id)) ?? "";
      if (!secret) secret = (await pull(ctx, order.id, good.id)) ?? "";
      if (!secret) {
        await tell(ctx, order.uid, `${word}：${good.title}\n卡密刚好发完了，管理员正在补货，请稍等片刻或联系在线客服。`, opt.quiet);
        await say(ctx, `[缺货] 订单 ${order.order_no} 的商品 ${good.id} 卡密池已空`, "ship.empty");
        return { ok: false, reason: "卡密池已空" };
      }
    }
    const delivered = await tell(ctx, order.uid, `🎉 ${word}：${good.title}\n\n你的卡密：\n${secret}\n\n请立刻保存，同一张卡密只能领取一次。`, opt.quiet);
    if (!delivered) return { ok: false, reason: "用户暂时收不到私信，已保留发货内容，等用户 /start 后补发" };
    await finish(ctx.db, order.id, ctx.now);
    // 成交是常态，不值得打断站长：只落 logs，后台「日志」页和订单页都查得到。异常才 DM（见上面的 say）
    await note(ctx, `[成交·卡密]\n商品：${good.title}\n用户：${order.uid}\n订单：${order.order_no}`, "ship.card");
    return { ok: true };
  }

  // group
  const groupId = (good.group_id || "").trim();
  if (!groupId) {
    await tell(ctx, order.uid, `${word}：${good.title}\n这件商品还没绑定群组，请联系客服手动安排。`, opt.quiet);
    await say(ctx, `[待补配置] 订单 ${order.order_no} 的商品 ${good.id} 没有填群 ID`, "ship.no_group");
    return { ok: false, reason: "未配置群组 ID" };
  }

  const old = await ctx.db
    .prepare("SELECT link FROM invites WHERE order_id = ? AND dead = 0 AND expires_at > ? ORDER BY id DESC LIMIT 1")
    .bind(order.id, ctx.now)
    .first<{ link: string }>();
  const link = old?.link || (await makeLink(ctx, groupId));
  if (!link) {
    await tell(ctx, order.uid, `${word}：${good.title}\n生成入群链接失败，请稍后重试，管理员已经收到提醒。`, opt.quiet);
    await say(ctx, `[发货失败] 订单 ${order.order_no} 生成邀请链接失败（群 ${groupId}）`, "ship.link_failed");
    return { ok: false, reason: "生成邀请链接失败" };
  }

  if (!old) {
    await ctx.db
      .prepare("INSERT INTO invites (order_id, uid, group_id, link, created_at, expires_at, dead) VALUES (?, ?, ?, ?, ?, ?, 0)")
      .bind(order.id, order.uid, groupId, link, ctx.now, ctx.now + LINK_TTL)
      .run();
  }

  const delivered = await tell(
    ctx,
    order.uid,
    `✅ ${word}：${good.title}\n\n下面是一次性入群链接，1 小时内有效，只能进一个人：\n${link}\n\n点「加入群组」后本消息会自动更新，链接在你进群后立即作废。`,
    opt.quiet,
  );
  if (!delivered) return { ok: false, reason: "用户暂时收不到入群链接，已保留链接，等用户 /start 后补发" };
  await note(ctx, `[成交·拉群]\n商品：${good.title}，金额 ¥${good.price}\n用户：${order.uid}\n通道：${order.provider}\n等待入群\n${order.order_no}`, "ship.invite");
  return { ok: true };
}

/** 带退避的三次尝试：Telegram 偶发 5xx，不重试就会出现「已付款没收到链接」。 */
async function makeLink(ctx: Ctx, groupId: string): Promise<string> {
  const chat = /^-?\d+$/.test(groupId) ? Number(groupId) : groupId;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await ctx.bot.makeLink(chat, { expire_date: ctx.now + LINK_TTL, member_limit: 1 });
      if (r.invite_link) return r.invite_link;
    } catch {
      await new Promise((res) => setTimeout(res, 400 * 2 ** i));
    }
  }
  return "";
}

/** 后台人工补发邀请链接。 */
export async function resend(ctx: Ctx, order: Order, good: Good): Promise<string> {
  const chat = /^-?\d+$/.test(good.group_id) ? Number(good.group_id) : good.group_id;
  if (!good.group_id) return "该商品没有绑定群组，先去商品页填群 ID。";
  let r: { invite_link?: string };
  try {
    r = await ctx.bot.makeLink(chat, { expire_date: ctx.now + LINK_TTL, member_limit: 1 });
  } catch (e) {
    return `Telegram 拒绝生成链接：${(e as Error).message}。常见原因是机器人不是群管理员。`;
  }
  const link = r.invite_link ?? "";
  if (!link) return "Telegram 没有返回链接，请确认机器人在群内且有「邀请成员」权限。";
  await ctx.db
    .prepare("INSERT INTO invites (order_id, uid, group_id, link, created_at, expires_at, dead) VALUES (?, ?, ?, ?, ?, ?, 0)")
    .bind(order.id, order.uid, good.group_id, link, ctx.now, ctx.now + LINK_TTL)
    .run();
  if (order.uid <= 0) return "链接已生成，这笔是网页订单，请让买家刷新领取页查看。";
  const sent = await ctx.bot.say(order.uid, `补发的一次性入群链接（1 小时内有效）：\n${link}`).then(() => true).catch(() => false);
  return sent ? `已向用户 ${order.uid} 补发链接` : `链接已生成，但用户 ${order.uid} 收不到私信（多半是没先 /start）`;
}

/**
 * 机器人在群里的身份检查。
 *
 * 三态而不是布尔：查询失败和权限不足必须区分，
 * 否则网络抖动会被误判为配置成功或配置失败。
 */
export type GroupProbe = "ok" | "notadmin" | "error";

export async function probeGroup(ctx: Ctx, groupId: string): Promise<GroupProbe> {
  const chat = /^-?\d+$/.test(groupId) ? Number(groupId) : groupId;
  try {
    const me = await ctx.bot.who();
    const m = await ctx.bot.member(chat, me.id ?? 0);
    return m.status === "administrator" || m.status === "creator" ? "ok" : "notadmin";
  } catch {
    return "error";
  }
}

export const GROUP_HINT: Record<GroupProbe, string> = {
  ok: "机器人在群里是管理员，可以生成一次性邀请链接。",
  notadmin: "机器人不是该群的管理员（或群 ID 写错）。请把它拉进群并设为管理员，授予「邀请成员」权限，否则付款后发不出链接。",
  error: "暂时问不到机器人在该群的身份（网络或群 ID 问题）。这次先保存，等网络恢复后到「自检」页复查。",
};

/** 用户进群成功后，把订单收尾并更新那条付款回执消息。 */
export async function seal(ctx: Ctx, order: Order, title: string): Promise<void> {
  await finish(ctx.db, order.id, ctx.now);
  // 网页订单没有可原地更新的 TG 消息，状态落库即可，买家在领取页看到结果
  if (order.uid > 0) {
    await rewrite(ctx, order.uid, `🎊 已确认你加入「${title}」\n本次订单已完成，链接同时作废。\n感谢支持，遇到问题随时找在线客服。`);
  }
}
