/**
 * Telegram 更新分发。
 *
 * 四类事件：my_chat_member（机器人自己进出群）、chat_member（入群，见 members.ts）、
 * callback_query（按钮）、message（文本/图片）。
 * 私聊驱动前台流程；群里只干三件事 —— 记下群名（建抽奖时能点选）、抽奖按钮（l.*）、
 * 抽奖参与关键词，其余群消息一律不回，避免机器人在客户群里刷屏。
 */
import type { Ctx, TgCallback, TgMessage, TgUpdate, TgUser } from "../model.ts";
import { isBoss } from "../kernel/runtime.ts";
import { allow, note } from "../kernel/persist.ts";
import { botMoved, remember } from "../kernel/rooms.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { handle as admin } from "../back/routes.ts";
import { abort, feed, photo as coverIn, pending } from "../back/flow.ts";
import { command as lotStart } from "../back/lottery.ts";
import { claim, shout, tapIn } from "../trade/lottery.ts";
import { route as frontRoute, text as frontText } from "../front/actions.ts";
import { home } from "../front/browse.ts";
import { menu } from "../back/kit.ts";
import { member } from "./members.ts";

export async function update(ctx: Ctx, upd: TgUpdate): Promise<void> {
  if (upd.my_chat_member) return botMoved(ctx, upd.my_chat_member);
  if (upd.chat_member) {
    // 别人的进出事件里也带着群名，顺手记一笔（remember 内部会挡掉重复写）
    if (upd.chat_member.chat?.type) await remember(ctx, String(upd.chat_member.chat.id), upd.chat_member.chat.title ?? "", upd.chat_member.chat.type);
    return member(ctx, upd.chat_member);
  }
  if (upd.callback_query) return tapThrough(ctx, upd.callback_query);
  const msg = upd.message ?? upd.edited_message;
  if (msg) return speaking(ctx, msg);
}

/**
 * 陌生人碰后台要留下能点名的记录。Telegram 送进来的请求只有 bot 服务器地址，
 * 所以这里的「谁」是 id + @username；每人每小时最多记 3 条，免得日志本身被刷成放大器。
 */
async function probe(ctx: Ctx, from: TgUser, what: string): Promise<void> {
  if (!(await allow(ctx.db, "probe", from.id, 3, 3600))) return;
  await note(ctx, `${from.id} @${from.username ?? "无用户名"} ${(from.first_name ?? "").trim()} 碰后台 ${what}`.replace(/\s+/g, " ").slice(0, 300), "tg.probe");
}

async function tapThrough(ctx: Ctx, cb: TgCallback): Promise<void> {
  const uid = cb.from.id;
  const data = cb.data ?? "";
  const priv = cb.message?.chat.type === "private" || !cb.message;
  try {
    if (data.startsWith("m.")) {
      if (!isBoss(ctx, uid)) await probe(ctx, cb.from, data);
      await admin(ctx, uid, data);
      await ctx.bot.answer(cb.id, priv ? undefined : "只在这里能用");
      return;
    }
    if (data.startsWith("l.")) {
      // 抽奖按钮是设计上要能在群里点的，提示语由 lottery 自己发（它才知道人数和状态）
      await tapIn(ctx, cb, data);
      return;
    }
    if (data.startsWith("f.")) {
      if (!priv) {
        await ctx.bot.answer(cb.id, "请到机器人私聊里下单");
        return;
      }
      await frontRoute(ctx, uid, data);
      await ctx.bot.answer(cb.id);
      return;
    }
    await ctx.bot.answer(cb.id, "按钮已失效");
  } catch (e) {
    await ctx.bot.answer(cb.id, "操作失败，请重试");
    await ctx.db.prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)").bind("tg.callback", `${data} → ${(e as Error).message}`.slice(0, 800), ctx.now).run().catch(() => {});
  }
}

async function speaking(ctx: Ctx, msg: TgMessage): Promise<void> {
  if (msg.chat.type !== "private") return groupSpeak(ctx, msg);
  const uid = msg.from?.id ?? msg.chat.id;
  const boss = isBoss(ctx, uid);

  // 图片只可能是后台向导在等封面，其它场景一律当前台消息
  const pic = msg.photo?.at(-1)?.file_id;
  if (pic) {
    if (await coverIn(ctx, uid, pic)) return;
    await rewrite(ctx, uid, boss ? "这里不需要发图片，用下面的按钮操作。" : "我收不到图片，请直接发文字或点按钮。", [line(tap("🏪 首页", "f.home"))]);
    return;
  }

  const raw = (msg.text ?? "").trim();
  if (!raw) return;
  const cmd = raw.split(/\s+/)[0].toLowerCase().replace(/@[\w]+$/, "");

  if (cmd === "/admin" || cmd === "/panel") {
    if (!boss) {
      await probe(ctx, msg.from ?? { id: uid }, cmd);
      await rewrite(ctx, uid, "这里没有你能用的东西。", [line(tap("🏪 首页", "f.home"))]);
      return;
    }
    await menu(ctx, uid);
    return;
  }

  if (cmd === "/cancel") {
    if (await pending(ctx, uid)) return abort(ctx, uid);
    await frontText(ctx, msg);
    return;
  }

  // 后台向导优先：站长正在贴卡密/改文案时，别把这段文字当兑换码吃掉
  if (await pending(ctx, uid)) {
    if (await feed(ctx, uid, raw)) return;
  }
  if (await frontText(ctx, msg)) return;

  // 认不出的文本：先给他捞一次欠着的奖品，捞到了就不用再说「不确定你要做什么」
  const { got, stuck } = await claim(ctx, uid);
  if (got || stuck) {
    await rewrite(ctx, uid, got ? "🎁 你在群抽奖里的奖已经发到这条聊天里了，往上翻一条。" : "🎁 你确实中了群抽奖的奖，但这件商品暂时没货。\n补上库存后再发一次 /start 就能领。", [line(tap("🏪 首页", "f.home"))]);
    return;
  }

  await rewrite(ctx, uid, boss ? "不确定你要做什么，控制台在这里。" : "点首页的按钮下单就行，有问题找在线客服。", [
    line(tap("🏠 控制台", "m.menu"), tap("🏪 首页", "f.home")),
  ]);
}

/** 群消息：记下这个群，然后只处理抽奖的 /抽奖 命令与参与关键词，其它一概不回。 */
async function groupSpeak(ctx: Ctx, msg: TgMessage): Promise<void> {
  const raw = (msg.text ?? "").trim();
  await remember(ctx, String(msg.chat.id), msg.chat.title ?? "", msg.chat.type ?? "group");
  if (!raw) return;
  const cmd = raw.split(/\s+/)[0].toLowerCase().replace(/@[\w]+$/, "");
  if (cmd === "/抽奖" || cmd === "/lottery") {
    // 站长在群里喊一句，就把他拉到私聊向导里填参数，群 ID 顺手带上
    if (isBoss(ctx, msg.from?.id ?? 0)) await lotStart(ctx, msg.from!.id, String(msg.chat.id));
    return;
  }
  await shout(ctx, msg);
}

/** 首次私聊且没有任何命令时，给一个明确入口而不是静默。 */
export async function hello(ctx: Ctx, uid: number): Promise<void> {
  await home(ctx, uid);
}
