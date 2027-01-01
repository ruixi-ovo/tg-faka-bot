/**
 * 偏好项（options 表）的统一读写口。
 *
 * 配置键、默认值和取值范围集中定义，其余模块只能通过函数访问，避免键名漂移。
 */
import type { Ctx } from "../model.ts";
import { opt, optDrop, optNum, optOn, optSet } from "./persist.ts";

export const DEFAULTS = {
  homeTitle: "欢迎光临本店",
  homeIntro: "看中哪个直接点下面的按钮",
  buttonFmt: "{title} ¥{price}",
  noticeUsdt:
    "⚠️ 用 USDT 付款前先看一眼到账金额\n\n" +
    "· 从交易所（币安/欧易/火币）转出会被扣 1U 矿工手续费\n" +
    "  例：应付 10U，请实际转出 11U，否则到账不足系统不会放行\n" +
    "· 从钱包（TP / imToken / Bitpie）直接转，按应付金额转即可\n" +
    "  矿工费由钱包另付，不会从本金里扣\n\n" +
    "付款成功后 1–3 分钟内自动发货，机器人会把你拉进会员群。",
  noticeRmb:
    "🔔 微信 / 支付宝 付款须知\n\n" +
    "· 按页面显示的金额一次付清，不要分笔\n" +
    "· 扫码付完请不要立刻关闭页面\n" +
    "· 到账后系统自动发货，一般 1–3 分钟\n\n" +
    "如果长时间没收到，点付款页的「重新核对」按钮即可。",
};

// ---------------------------------------------------------------- 首页外观

export interface Front {
  title: string;
  intro: string;
  cover: string;
  perRow: number;
  fmt: string;
}

export async function front(db: D1Database): Promise<Front> {
  const [title, intro, cover, perRow, fmt] = await Promise.all([
    opt(db, "front.title", DEFAULTS.homeTitle),
    opt(db, "front.intro", DEFAULTS.homeIntro),
    opt(db, "front.cover", ""),
    optNum(db, "front.per_row", 2),
    opt(db, "front.fmt", DEFAULTS.buttonFmt),
  ]);
  return {
    title: title.trim() || DEFAULTS.homeTitle,
    intro: intro.trim() || DEFAULTS.homeIntro,
    cover: cover.trim(),
    perRow: Math.max(1, Math.min(4, perRow)),
    fmt: fmt || DEFAULTS.buttonFmt,
  };
}

export function setFront(db: D1Database, key: "title" | "intro" | "cover" | "fmt", value: string): Promise<void> {
  return optSet(db, `front.${key}`, value);
}

export function setPerRow(db: D1Database, n: number): Promise<void> {
  return optSet(db, "front.per_row", String(Math.max(1, Math.min(4, n))));
}

/** 商品按钮文案：只支持 {title} / {price} 两个占位符。 */
export function label(fmt: string, g: { title: string; price: number }): string {
  return fmt.replace(/\{title\}/g, g.title).replace(/\{price\}/g, String(g.price));
}

// ---------------------------------------------------------------- 收银台外观

export function payPerRow(db: D1Database): Promise<number> {
  return optNum(db, "front.pay_per_row", 3).then((n) => Math.max(1, Math.min(4, n)));
}
export function setPayPerRow(db: D1Database, n: number): Promise<void> {
  return optSet(db, "front.pay_per_row", String(Math.max(1, Math.min(4, n))));
}

// ---------------------------------------------------------------- 公告

export type NoticeSlot = "usdt" | "rmb";

export function noticeSlotOf(provider: string, kind: string): NoticeSlot {
  return kind === "usdt" || provider.startsWith("usdt") ? "usdt" : "rmb";
}

export async function noticeText(db: D1Database, slot: NoticeSlot): Promise<string> {
  const custom = (await opt(db, `notice.${slot}`, "")).trim();
  return custom || (slot === "usdt" ? DEFAULTS.noticeUsdt : DEFAULTS.noticeRmb);
}

export function setNoticeText(db: D1Database, slot: NoticeSlot, text: string): Promise<void> {
  return text ? optSet(db, `notice.${slot}`, text) : optDrop(db, `notice.${slot}`);
}

/** 每条通道各自的公告开关（关掉后直接进入付款页）。 */
export function noticeOn(db: D1Database, code: string): Promise<boolean> {
  return optOn(db, `notice.on.${code}`, true);
}
export function setNoticeOn(db: D1Database, code: string, on: boolean): Promise<void> {
  return optSet(db, `notice.on.${code}`, on ? "1" : "0");
}

// ---------------------------------------------------------------- 客服

export function support(db: D1Database): Promise<string> {
  return opt(db, "support.link", "");
}
export function setSupport(db: D1Database, v: string): Promise<void> {
  return optSet(db, "support.link", v);
}

// ---------------------------------------------------------------- 订单时限

/** 单位秒。缺省读环境变量，环境变量也没配就 15 分钟。 */
export async function expireAfter(ctx: Ctx, code: string): Promise<number> {
  const per = await optNum(ctx.db, `pay.timeout.${code}`, 0);
  if (per > 0) return per;
  const global = Number.parseInt(ctx.env.ORDER_TIMEOUT_SECONDS ?? "", 10);
  return global > 0 ? global : 900;
}

export function setExpireAfter(db: D1Database, code: string, secs: number): Promise<void> {
  return optSet(db, `pay.timeout.${code}`, String(Math.max(60, Math.min(86400, secs))));
}

/** 两个人民币渠道低于此金额支付网关一般不收单，低于就跳过该渠道。 */
export const FLOOR_RMB = 3;

// ---------------------------------------------------------------- 支付顺序

/** 逗号分隔的通道 code 顺序，空串表示按表内 rank。 */
export function payOrder(db: D1Database): Promise<string> {
  return opt(db, "pay.order", "");
}
export function setPayOrder(db: D1Database, v: string): Promise<void> {
  return optSet(db, "pay.order", v);
}
