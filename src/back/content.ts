/**
 * 后台：店铺内容与公告。
 *
 * 前台所有可见文案都收在 prefs.ts 的键表里，这一页就是那张表的编辑面。
 * 须知支持「恢复默认」——默认文案写在代码里，删掉 options 行即回到默认。
 */
import type { Ctx } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { DEFAULTS, front, label, noticeText, setFront, setNoticeText, setPerRow, setSupport, support } from "../kernel/prefs.ts";
import { opt } from "../kernel/persist.ts";
import { one } from "../trade/catalog.ts";
import { pnum } from "./kit.ts";
import { define, start } from "./flow.ts";

type Slot = "title" | "intro" | "cover" | "fmt" | "perrow" | "support" | "notice_usdt" | "notice_rmb";

export async function content(ctx: Ctx, uid: number): Promise<void> {
  const f = await front(ctx.db);
  const sup = await support(ctx.db);
  const body = [
    "📝 店铺内容",
    "",
    `店名：${f.title}`,
    `简介：${f.intro.slice(0, 60)}`,
    `封面：${f.cover ? "已设置" : "无"}`,
    `按钮文案：${f.fmt}`,
    `每行商品：${f.perRow} 个`,
    `客服：${sup || "未设置"}`,
    "",
    "付款须知是用户点开通道后看到的那段说明，留空则用内置默认文案。",
  ].join("\n");
  await rewrite(ctx, uid, body, [
    line(tap("🏪 店名", "m.cf.title"), tap("🧭 简介", "m.cf.intro")),
    line(tap("🖼 封面", "m.cf.cover"), tap("🔤 按钮文案", "m.cf.fmt")),
    line(tap("🔢 每行商品数", "m.cf.perrow"), tap("💬 客服", "m.cf.support")),
    line(tap("📢 USDT 须知", "m.cf.nusdt"), tap("📢 人民币须知", "m.cf.nusdtrmb")),
    line(tap("👀 用户视角首页", "f.home"), tap("🏠 控制台", "m.menu")),
  ]);
}

const ASKS: Record<Slot, string> = {
  title: "店名会显示在首页最上面，直接发新名字。",
  intro: "首页简介，一句话说明这家店卖什么。",
  cover: "首页封面：发图片链接，或直接发图；发「跳过」清除封面。",
  fmt: "商品按钮文案模板，可用占位符 {title} 和 {price}。\n例如「{title} ¥{price}」或「¥{price} ｜ {title}」。",
  perrow: "首页每行放几个商品按钮？填 1–4。",
  support: "客服入口：可以是 t.me 链接、@用户名，或一段联系方式文字。",
  notice_usdt: "USDT 付款须知正文（贴上来会整段替换）。\n发「跳过」恢复系统默认文案。",
  notice_rmb: "微信/支付宝付款须知正文。\n发「跳过」恢复系统默认文案。",
};

const FLOW_IDS: Record<Slot, string> = {
  title: "cf.title",
  intro: "cf.intro",
  cover: "cf.cover",
  fmt: "cf.fmt",
  perrow: "cf.perrow",
  support: "cf.support",
  notice_usdt: "cf.notice_usdt",
  notice_rmb: "cf.notice_rmb",
};

define({
  id: "cf.title",
  title: "🏪 店名",
  steps: [{ k: "v", ask: ASKS.title, kind: "text" }],
  async done(ctx, uid, got) {
    await setFront(ctx.db, "title", got.v);
    await content(ctx, uid);
    return undefined;
  },
});

define({
  id: "cf.intro",
  title: "🧭 首页简介",
  steps: [{ k: "v", ask: ASKS.intro, kind: "multi" }],
  async done(ctx, uid, got) {
    await setFront(ctx.db, "intro", got.v);
    await content(ctx, uid);
    return undefined;
  },
});

define({
  id: "cf.cover",
  title: "🖼 首页封面",
  steps: [{ k: "v", ask: ASKS.cover, kind: "cover", opt: true }],
  async done(ctx, uid, got) {
    await setFront(ctx.db, "cover", got.v);
    await content(ctx, uid);
    return undefined;
  },
});

define({
  id: "cf.fmt",
  title: "🔤 按钮文案",
  steps: [{ k: "v", ask: ASKS.fmt, kind: "text" }],
  async done(ctx, uid, got) {
    if (!/\{title\}/.test(got.v) && !/\{price\}/.test(got.v)) {
      return "模板里至少要有一个占位符 {title} 或 {price}，否则按钮会变成空白。";
    }
    await setFront(ctx.db, "fmt", got.v);
    const g = await ctx.db.prepare("SELECT id,title,price FROM goods ORDER BY id DESC LIMIT 1").first<{ id: number; title: string; price: number }>();
    await content(ctx, uid);
    return g ? `预览：「${label(got.v, { title: g.title, price: g.price })}」` : "已保存。";
  },
});

define({
  id: "cf.perrow",
  title: "🔢 每行商品数",
  steps: [{ k: "v", ask: ASKS.perrow, kind: "num" }],
  async done(ctx, uid, got) {
    await setPerRow(ctx.db, pnum(got.v, 2));
    await content(ctx, uid);
    return undefined;
  },
});

define({
  id: "cf.support",
  title: "💬 客服入口",
  steps: [{ k: "v", ask: ASKS.support, kind: "text", opt: true }],
  async done(ctx, uid, got) {
    await setSupport(ctx.db, got.v);
    await content(ctx, uid);
    return undefined;
  },
});

for (const slot of ["notice_usdt", "notice_rmb"] as Slot[]) {
  define({
    id: FLOW_IDS[slot],
    title: slot === "notice_usdt" ? "📢 USDT 付款须知" : "📢 人民币付款须知",
    steps: [{ k: "v", ask: ASKS[slot], kind: "multi", opt: true }],
    async done(ctx, uid, got) {
      const which = slot === "notice_usdt" ? "usdt" : "rmb";
      await setNoticeText(ctx.db, which, got.v === "" ? "" : got.v);
      const back = got.v === "" ? "已恢复系统默认文案。" : "已保存。";
      const now = await noticeText(ctx.db, which);
      return `${back}\n\n当前生效内容（${now.length} 字）：\n${which === "usdt" && now === DEFAULTS.noticeUsdt ? "（默认）" : ""}${now.slice(0, 400)}`;
    },
  });
}

/** m.cf.<slug> 分发 */
export async function edit(ctx: Ctx, uid: number, slug: string): Promise<void> {
  const map: Record<string, Slot> = {
    title: "title",
    intro: "intro",
    cover: "cover",
    fmt: "fmt",
    perrow: "perrow",
    support: "support",
    nusdt: "notice_usdt",
    nusdtrmb: "notice_rmb",
  };
  const slot = map[slug];
  if (!slot) return content(ctx, uid);
  await start(ctx, uid, FLOW_IDS[slot]);
}

/** 首页文案总览（含当前落库值与默认值差异） */
export async function peek(ctx: Ctx, uid: number): Promise<void> {
  const f = await front(ctx.db);
  const custom = await opt(ctx.db, "front.cover", "");
  await rewrite(ctx, uid, ["当前前台：", "", `标题：${f.title}`, `简介：${f.intro}`, `封面：${custom || "无"}`, `按钮：${f.fmt}`, `每行：${f.perRow}`].join("\n"), [
    line(tap("⬅️ 内容页", "m.content")),
  ]);
}
