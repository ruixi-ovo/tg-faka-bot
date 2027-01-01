/**
 * 领域模型。
 *
 * 表名与取值全部是本项目自己的命名（goods/cards/vouchers/providers…）：
 *   mode  交付方式 group | fixed_card | card_pool
 *   pay   收款方式 pay  | code       | both
 * 两者正交，所以「兑换码商品」不是一条独立发货分支，
 * 而是「pay 含 code 的普通商品」。
 */

export type FulfillMode = "group" | "fixed_card" | "card_pool";
export type PayMode = "pay" | "code" | "both";
export type OrderState = "open" | "paid" | "done" | "dead";
export type VoucherState = "new" | "used" | "off";
export type ProviderKind = "lemon" | "usdt";

export interface Good {
  id: number;
  title: string;
  price: number;
  cover: string;
  detail: string;
  group_id: string;
  mode: FulfillMode;
  fixed_card: string;
  pay: PayMode;
  state: string; // live | off
  rank: number | null;
  created_at: number | null;
}

export interface Order {
  id: number;
  uid: number;
  goods_id: number;
  amount: number;
  provider: string;
  state: OrderState;
  order_no: string;
  created_at: number;
  paid_at: number | null;
  done_at: number | null;
  voucher_id: number | null;
  origin: string;
  ticket: string | null;
}

export interface Provider {
  id: number;
  code: string;
  label: string;
  kind: ProviderKind;
  /** 易支付协议里的 type 值（alipay / wxpay / qqpay / usdt），usdt 类通道不用 */
  sub_type: string;
  pid: string;
  secret: string;
  pay_url: string;
  query_url: string;
  watch_addr: string;
  chain: string;
  slug_mode: number;
  is_on: number;
  rank: number;
}

export interface Voucher {
  id: number;
  goods_id: number;
  code: string;
  state: VoucherState;
  batch: string | null;
  uid: number | null;
  order_id: number | null;
  used_at: number | null;
  created_at: number;
}

export type LotteryState = "live" | "drawing" | "drawn" | "off";
export type PrizeState = "held" | "shipped" | "void";

/** 一场抽奖：群里的一条消息 + 一批参与者 + 若干份绑定的商品。 */
export interface Lot {
  id: number;
  group_id: string;
  goods_id: number;
  prize: number;
  keyword: string;
  cap: number;
  draw_at: number;
  note: string;
  state: LotteryState;
  msg_id: number;
  created_by: number;
  created_at: number;
  drawn_at: number | null;
}

/** 一条中奖记录。held = 名单已定但货还没到手（没私聊过机器人，或当时缺货）。 */
export interface Prize {
  id: number;
  lottery_id: number;
  uid: number;
  goods_id: number;
  state: PrizeState;
  order_id: number | null;
  created_at: number;
  shipped_at: number | null;
  handle?: string;
}

export interface TgUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: TgCallback;
  chat_member?: TgChatMember;
  /** 机器人自己被拉进群/踢出群。不受隐私模式影响，是群名单最可靠的来源。 */
  my_chat_member?: TgChatMember;
}

export interface TgMessage {
  message_id: number;
  chat: { id: number; type?: string; username?: string; title?: string };
  from?: TgUser;
  text?: string;
  photo?: Array<{ file_id: string }>;
}

export interface TgCallback {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgChatMember {
  chat: { id: number; username?: string; type?: string; title?: string };
  new_chat_member: { status: string; user: TgUser };
  invite_link?: { invite_link?: string };
}

export interface Keyboard {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string; url?: string }>>;
}

export type Button = { text: string; callback_data?: string; url?: string };
export type ButtonRow = Button[];

/** 每个处理器都能拿到的运行时上下文。 */
export interface Ctx {
  env: Env;
  db: D1Database;
  bot: Bot;
  base: string;
  boss: number;
  now: number;
  /** 本次 invocation 的额度计数（见 kernel/meter.ts） */
  m: Tick;
  bg: (p: Promise<unknown>) => void;
}

/** 单次 invocation 内数出来的子请求：out = 外呼（免费档上限 50），d1 = 数据库语句（上限 1000）。 */
export interface Tick {
  out: number;
  d1: number;
}

/** usage_daily 的一行，也是 isolate 里正在攒的那份账。 */
export interface Day {
  day: number;
  reqs: number;
  cron: number;
  reads: number;
  writes: number;
  subMax: number;
  errs: number;
}

export interface Bot {
  call<T = unknown>(method: string, payload?: Record<string, unknown>): Promise<T>;
  /** cid 允许 @username：抽奖群/商品群都可能是公开群，站长填的是名字而不是 -100 数字。 */
  say(cid: number | string, text: string, opts?: Record<string, unknown>): Promise<{ message_id: number }>;
  pic(cid: number, photo: unknown, caption?: string, opts?: Record<string, unknown>): Promise<{ message_id: number }>;
  edit(cid: number | string, mid: number, text: string, opts?: Record<string, unknown>): Promise<unknown>;
  drop(cid: number | string, mid: number): Promise<unknown>;
  answer(id: string, text?: string): Promise<void>;
  makeLink(cid: number | string, opts?: Record<string, unknown>): Promise<{ invite_link?: string }>;
  killLink(cid: number | string, link: string): Promise<unknown>;
  member(cid: number | string, uid: number): Promise<{ status?: string }>;
  who(): Promise<{ id?: number; username?: string }>;
  send(cid: number, method: string, form: FormData): Promise<boolean>;
}
