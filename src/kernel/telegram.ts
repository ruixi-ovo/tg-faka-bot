/**
 * Telegram Bot API 客户端 + 消息排版。
 *
 * 使用入站 webhook 和出站 fetch，并负责两项基础能力：
 *   1. 单屏替换：上一条消息 ID 存在 cursors 表
 *   2. 临时消息删除：交给 ctx.bg 执行
 */
import type { Bot, Button, ButtonRow, Ctx, Keyboard } from "../model.ts";
import type { Slot } from "./persist.ts";
import { cursorSave, cursorTake } from "./persist.ts";

const API = "https://api.telegram.org/bot";

/**
 * apiBase 默认是官方域名。留一个口子有两个用处：
 * 自建 Bot API server / onion 网关，以及本地冒烟测试时指向假接口，
 * 不然没有 token 就完全跑不到发货之后的分支。
 */
export function connect(token: string, apiBase = API, hit?: () => void): Bot {
  async function call<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    hit?.();
    const res = await fetch(`${apiBase}${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: T };
    // 40015 群不存在 / 403 被拉黑 / 400 message is not modified 都是业务常规分支，交给调用方决定
    if (!j.ok) throw new Error(`tg:${method}: ${j.description ?? res.status}`);
    return j.result as T;
  }

  const pack = (opts: Record<string, unknown> = {}) => {
    const o = { ...opts };
    if (o.reply_markup && typeof o.reply_markup === "object") o.reply_markup = JSON.stringify(o.reply_markup as Keyboard);
    return o;
  };

  return {
    call,
    say(cid, text, opts = {}) {
      return call<{ message_id: number }>("sendMessage", { chat_id: cid, text, disable_web_page_preview: true, ...pack(opts) });
    },
    async pic(cid, photo, caption, opts = {}) {
      if (photo instanceof Uint8Array) {
        const fd = new FormData();
        fd.append("chat_id", String(cid));
        if (caption) fd.append("caption", caption);
        for (const [k, v] of Object.entries(pack(opts))) fd.append(k, k === "reply_markup" ? String(v) : String(v));
        fd.append("photo", new Blob([photo.slice()], { type: "image/png" }), "code.png");
        return (await upload<{ message_id: number }>(cid, "sendPhoto", fd, token, apiBase, hit))!;
      }
      return call<{ message_id: number }>("sendPhoto", { chat_id: cid, photo, ...(caption ? { caption } : {}), ...pack(opts) });
    },
    edit(cid, mid, text, opts = {}) {
      return call("editMessageText", { chat_id: cid, message_id: mid, text, ...pack(opts) });
    },
    drop(cid, mid) {
      return call("deleteMessage", { chat_id: cid, message_id: mid });
    },
    async answer(id, text) {
      await call("answerCallbackQuery", text ? { callback_query_id: id, text } : { callback_query_id: id }).catch(() => {});
    },
    makeLink(cid, opts = {}) {
      return call<{ invite_link?: string }>("createChatInviteLink", { chat_id: cid, ...opts });
    },
    killLink(cid, link) {
      return call("revokeChatInviteLink", { chat_id: cid, invite_link: link });
    },
    member(cid, uid) {
      return call<{ status?: string }>("getChatMember", { chat_id: cid, user_id: uid });
    },
    who() {
      return call<{ id?: number; username?: string }>("getMe");
    },
    async send(cid, method, form) {
      const r = await upload<unknown>(cid, method, form, token, apiBase, hit);
      return r !== null;
    },
  };
}

async function upload<T>(cid: number, method: string, form: FormData, token: string, apiBase = API, hit?: () => void): Promise<T | null> {
  hit?.();
  const res = await fetch(`${apiBase}${token}/${method}`, { method: "POST", body: form });
  const j = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T };
  return j.ok ? (j.result as T) : null;
}

// ---------------------------------------------------------------- 键盘

/** callback_data 上限 64 字节，超了 Telegram 直接报错，这里提前炸出来。 */
export function board(rows: ButtonRow[]): Keyboard {
  for (const r of rows) {
    for (const b of r) {
      if (b.callback_data && new TextEncoder().encode(b.callback_data).length > 64) {
        throw new Error(`callback_data 超长: ${b.callback_data}`);
      }
    }
  }
  return { inline_keyboard: rows };
}

export function tap(text: string, path: string): Button {
  return { text, callback_data: path };
}

export function href(text: string, url: string): Button {
  return { text, url };
}

export function line(...buttons: Button[]): ButtonRow {
  return buttons;
}

/** 按每行 n 个把按钮铺成网格（首页商品、支付方式都用它）。 */
export function grid(items: Button[], perRow: number): ButtonRow[] {
  const out: ButtonRow[] = [];
  for (let i = 0; i < items.length; i += perRow) out.push(items.slice(i, i + perRow));
  return out;
}

// ---------------------------------------------------------------- 发送

/** 同屏替换：先删掉本槽位记着的那条，再发新的。 */
export async function rewrite(ctx: Ctx, cid: number, text: string, rows?: ButtonRow[], slot: Slot = "main"): Promise<number> {
  const prev = await cursorTake(ctx.db, cid, slot);
  if (prev) await ctx.bot.drop(cid, prev).catch(() => {});
  const msg = await ctx.bot.say(cid, text, rows ? { reply_markup: board(rows) } : {});
  await cursorSave(ctx.db, cid, slot, msg.message_id);
  return msg.message_id;
}

/** 带图同屏替换（封面图/二维码）。图片发不出去时退回纯文本。 */
export async function rewritePic(ctx: Ctx, cid: number, photo: string, text: string, rows?: ButtonRow[], slot: Slot = "main"): Promise<boolean> {
  const prev = await cursorTake(ctx.db, cid, slot);
  try {
    const msg = await ctx.bot.pic(cid, photo, text, rows ? { reply_markup: board(rows) } : {});
    if (prev) await ctx.bot.drop(cid, prev).catch(() => {});
    await cursorSave(ctx.db, cid, slot, msg.message_id);
    return true;
  } catch {
    await rewrite(ctx, cid, text, rows, slot);
    return false;
  }
}

/** 一闪而过的提示：响应先返回，删除在后台完成。 */
export async function flash(ctx: Ctx, cid: number, text: string, secs = 3): Promise<void> {
  let msg: { message_id: number };
  try {
    msg = await ctx.bot.say(cid, text);
  } catch {
    return;
  }
  const job = new Promise<void>((resolve) => {
    setTimeout(() => {
      ctx.bot.drop(cid, msg.message_id).catch(() => {});
      resolve();
    }, Math.max(1, secs) * 1000);
  });
  ctx.bg(job);
}

/** 原地改文案（确认/取消这类不新增消息的场景）。 */
export async function retarget(ctx: Ctx, cid: number, mid: number, text: string, rows?: ButtonRow[]): Promise<void> {
  await ctx.bot.edit(cid, mid, text, rows ? { reply_markup: board(rows) } : {}).catch(() => {});
}

/** MarkdownV2 会吞掉未转义的特殊字符，任何来自数据库的文本都要过这里。 */
export function plain(s: unknown): string {
  return String(s ?? "").replace(/([_*[\]()~`>#+\-=|{}.!\\])/g, "\\$1");
}

