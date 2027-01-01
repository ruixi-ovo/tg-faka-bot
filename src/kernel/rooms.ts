/**
 * 机器人认识的群。
 *
 * Telegram 不提供「列出机器人所在的所有群」，机器人只在自己收到过事件时才晓得某个群存在。
 * 所以这份名单靠三条路攒出来：群消息（web/tg.ts 登记）、被拉进群、被踢出群（my_chat_member）。
 * 有了它，建抽奖的第一件事才是「点一个群名」而不是「去复制 -100 开头的数字」，
 * 也才能在发帖之前就回答「我到底在不在群里」——不然只能等发失败才知道。
 *
 * 写在 chats 表，读多写少：群消息量大时用 5 分钟的 isolate 缓存挡住重复写库。
 */
import type { Ctx, TgChatMember } from "../model.ts";
import { forget, memo } from "./persist.ts";

export interface Room {
  id: number;
  chat_id: string;
  title: string;
  kind: string;
  seen_at: number;
}

const COLS = "id,chat_id,title,kind,seen_at";
/** 私密群是 -100 开头的数字，公开群是 @名字；只有数字要转成 number 传给 Bot API。 */
const asChat = (s: string): number | string => (/^-?\d+$/.test(s) ? Number(s) : s);

/** 记下一个群。已经原样记过就不写库——每条群消息都 UPDATE 一次纯属白烧写额度。 */
export async function remember(ctx: Ctx, chatId: string, title = "", kind = "group"): Promise<void> {
  if (!chatId || !/^(group|supergroup)$/.test(kind)) return;
  const known = await memo("room.map", 300000, () =>
    ctx.db
      .prepare("SELECT chat_id,title FROM chats WHERE alive = 1")
      .all<{ chat_id: string; title: string }>()
      .then((r) => new Map(r.results.map((x) => [x.chat_id, x.title]))),
  );
  if (known.has(chatId) && (known.get(chatId) || !title)) return;
  await ctx.db
    .prepare(
      `INSERT INTO chats (chat_id,title,kind,alive,seen_at,updated_at) VALUES (?,?,?,1,?,?)
       ON CONFLICT(chat_id) DO UPDATE SET title = COALESCE(NULLIF(excluded.title,''), chats.title),
         alive = 1, seen_at = excluded.seen_at, updated_at = excluded.updated_at`,
    )
    .bind(chatId, title, kind, ctx.now, ctx.now)
    .run();
  forget("room.");
}

/** 被踢或退群：留着只会让站长点一个已经点不开的群。 */
export async function drop(ctx: Ctx, chatId: string): Promise<void> {
  await ctx.db.prepare("UPDATE chats SET alive = 0, updated_at = ? WHERE chat_id = ?").bind(ctx.now, chatId).run();
  forget("room.");
}

export async function list(ctx: Ctx, n = 12): Promise<Room[]> {
  const r = await ctx.db.prepare(`SELECT ${COLS} FROM chats WHERE alive = 1 ORDER BY updated_at DESC LIMIT ?`).bind(n).all<Room>();
  return r.results;
}

export function byId(ctx: Ctx, id: number): Promise<Room | null> {
  return ctx.db.prepare(`SELECT ${COLS} FROM chats WHERE id = ?`).bind(id).first<Room>();
}

export async function titleOf(ctx: Ctx, chatId: string): Promise<string> {
  const r = await ctx.db.prepare("SELECT title FROM chats WHERE chat_id = ?").bind(chatId).first<{ title: string }>();
  return r?.title ?? "";
}

/** my_chat_member：机器人自己的进出。这条不受隐私模式影响，是最可靠的名单来源。 */
export async function botMoved(ctx: Ctx, ev: TgChatMember): Promise<void> {
  const cid = ev.chat?.id;
  const kind = ev.chat?.type ?? "";
  if (!cid || kind === "private" || kind === "channel") return;
  const st = ev.new_chat_member?.status ?? "";
  if (st === "left" || st === "kicked") return drop(ctx, String(cid));
  if (st === "creator" || st === "administrator" || st === "member" || st === "restricted") {
    await remember(ctx, String(cid), ev.chat?.title ?? "", kind);
  }
}

/**
 * getChat：机器人在这个会话里才问得到，问不到就是没进去（或已被踢）。
 * 返回 null = 不在群里；返回 kind 让调用方分清「私聊」和「频道」这两种特殊情况。
 */
export async function peek(ctx: Ctx, chatId: string): Promise<{ title: string; kind: string } | null> {
  let c: { type?: string; title?: string } | undefined;
  try {
    c = await ctx.bot.call("getChat", { chat_id: asChat(chatId) });
  } catch {
    return null;
  }
  const kind = c?.type ?? "";
  if (!kind) return null;
  const title = c?.title ?? "";
  if (kind === "group" || kind === "supergroup") await remember(ctx, chatId, title, kind);
  return { title, kind };
}
