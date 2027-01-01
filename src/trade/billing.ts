/**
 * 支付通道（provider）注册表与下单。
 *
 * 一条通道 = providers 表里的一行，前台按钮、回调地址、查单都只认 code。
 * kind 决定协议：
 *   lemon —— 表单支付协议，参数 pid/type/out_trade_no/…/sign，MD5 小写、密钥直接拼尾
 *   usdt  —— USDT 支付协议，参数 merchantId/amount/chainType/to/orderNo/…/sign，MD5 大写、key=value 拼尾
 *
 * 注意：pid、out_trade_no、merchantId 这类字段名是上游协议规定的，不能改；
 * 我们自己的东西（表名、列名、回调路径、短链路径、订单号格式）全部重新设计。
 */
import type { Ctx, Good, Order, Provider } from "../model.ts";
import { checkSign, nonce, sign, ALNUM } from "../kernel/secure.ts";
import { out } from "../kernel/meter.ts";
import { forget, memo } from "../kernel/persist.ts";
import { FLOOR_RMB, payOrder } from "../kernel/prefs.ts";

export const COLS = "id,code,label,kind,sub_type,pid,secret,pay_url,query_url,watch_addr,chain,slug_mode,is_on,rank";

/** 包装方式：0 直链、1 短链 302、2 短链指向自带二维码的页面。 */
export const WRAP = { direct: 0, short: 1, qr: 2 } as const;

export function list(db: D1Database): Promise<Provider[]> {
  return memo("provider.list", 15000, async () => {
    const r = await db.prepare(`SELECT ${COLS} FROM providers ORDER BY COALESCE(rank, id) ASC, id ASC`).all<Provider>();
    return r.results;
  });
}

export async function lookup(db: D1Database, code: string): Promise<Provider | null> {
  return db.prepare(`SELECT ${COLS} FROM providers WHERE code = ?`).bind(code).first<Provider>();
}

/**
 * 通道是否可用。
 *
 * 审计结论之一：占位密钥（YOUR_API_KEY / xxx）等于没有验签，
 * 所以这里直接把「没配好」的通道排除在收款入口之外，而不是等到回调才失败。
 */
export function ready(p: Provider): boolean {
  if (!p.is_on) return false;
  const key = (p.secret || "").trim();
  const mid = (p.pid || "").trim();
  if (!key || !mid || /^(YOUR_API_KEY|CHANGE_ME|xxx+)$/i.test(key)) return false;
  if (p.kind === "usdt") return !!(p.pay_url || "").trim() && !!(p.watch_addr || "").trim();
  return !!(p.pay_url || "").trim();
}

export async function onAir(db: D1Database): Promise<Provider[]> {
  return (await list(db)).filter(ready);
}

export interface ProviderPatch {
  code: string;
  label?: string;
  kind?: Provider["kind"];
  sub_type?: string;
  pid?: string;
  secret?: string;
  pay_url?: string;
  query_url?: string;
  watch_addr?: string;
  chain?: string;
  slug_mode?: number;
  is_on?: number;
  rank?: number;
}

const UPDATABLE = ["label", "kind", "sub_type", "pid", "secret", "pay_url", "query_url", "watch_addr", "chain", "slug_mode", "is_on", "rank"] as const;

/** 存在则改，不存在则插入；secret 传空串表示「保留原值」，避免后台回显密钥。 */
export async function save(db: D1Database, patch: ProviderPatch): Promise<void> {
  const cols: string[] = ["code"];
  const vals: Array<string | number> = [patch.code];
  for (const k of UPDATABLE) {
    const v = patch[k];
    if (v === undefined) continue;
    if (k === "secret" && String(v).trim() === "") continue;
    cols.push(k);
    vals.push(typeof v === "number" ? v : String(v));
  }
  const dup = cols.filter((c) => c !== "code").map((c) => `${c} = excluded.${c}`);
  await db
    .prepare(`INSERT INTO providers (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT(code) DO UPDATE SET ${dup.join(",")}`)
    .bind(...vals)
    .run();
  forget("provider.");
}

export async function switchOn(db: D1Database, code: string, on: boolean): Promise<void> {
  await db.prepare("UPDATE providers SET is_on = ? WHERE code = ?").bind(on ? 1 : 0, code).run();
  forget("provider.");
}

/** 前台显示顺序上移/下移：跟相邻行换 rank（rank 缺失时用行序补齐）。 */
export async function move(db: D1Database, code: string, dir: -1 | 1): Promise<boolean> {
  const rows = await list(db);
  const i = rows.findIndex((r) => r.code === code);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= rows.length) return false;
  const base = rows.map((r, k) => r.rank ?? k + 1);
  const t = base[i];
  base[i] = base[j];
  base[j] = t;
  await db.batch(rows.map((r, k) => db.prepare("UPDATE providers SET rank = ? WHERE id = ?").bind(base[k], r.id)));
  forget("provider.");
  return true;
}

export async function drop(db: D1Database, code: string): Promise<void> {
  await db.prepare("DELETE FROM providers WHERE code = ?").bind(code).run();
  forget("provider.");
}

/**
 * 这条商品能用的通道：先按后台设定的顺序，再按 rank；低于门槛的人民币渠道直接不显示。
 * 机器人前台和网页收银台共用，避免两边各写一份排序规则。
 */
export async function choices(ctx: Ctx, g: Good): Promise<Provider[]> {
  const list = await onAir(ctx.db);
  const order = (await payOrder(ctx.db)).split(",").map((s) => s.trim()).filter(Boolean);
  const sorted = [...list].sort((a, b) => {
    if (order.length) {
      const ia = order.indexOf(a.code);
      const ib = order.indexOf(b.code);
      if (ia !== ib) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    }
    return 0;
  });
  return sorted.filter((p) => !(p.kind !== "usdt" && g.price < FLOOR_RMB && g.price > 0));
}

export const money = (n: number): string => (Math.round(n * 100) / 100).toFixed(2);

function qs(params: Record<string, string>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== "") u.set(k, v);
  return u.toString();
}

export interface Booked {
  /** 上游原始长链接（含签名），仅后台调试用 */
  url: string;
  /** 发给用户的链接 */
  short: string;
  /** 短链 key，wrap=0 时为空 */
  key: string;
}

/**
 * 生成收银台链接。
 *
 * 回调地址带通道 code，网关只能打到自己那条通道；
 * 返回值一定是「我们域名上的链接」（wrap=1/2），避免把带签名的长 URL 直接丢给用户。
 * ret 传空表示付款完回到 /paid/单号（机器人订单），网页订单传领取页地址进来。
 */
export async function book(ctx: Ctx, order: Order, good: Good, p: Provider, ret = ""): Promise<Booked> {
  const base = ctx.base;
  const notify = `${base}/hook/${p.code}`;
  const back = ret || `${base}/paid/${order.order_no}`;
  let params: Record<string, string>;

  if (p.kind === "usdt") {
    params = {
      merchantId: p.pid,
      amount: money(order.amount),
      chainType: (p.chain || "TRX").toUpperCase(),
      to: p.watch_addr,
      orderNo: order.order_no,
      notifyUrl: notify,
      returnUrl: back,
      remark: good.title.slice(0, 40),
    };
    params.sign = await sign(params, p.secret, "usdt");
  } else {
    params = {
      pid: p.pid,
      type: p.sub_type || p.code,
      out_trade_no: order.order_no,
      notify_url: notify,
      return_url: back,
      name: good.title.slice(0, 40),
      money: money(order.amount),
      sign_type: "MD5",
    };
    params.sign = await sign(params, p.secret, "lemon");
  }

  const gate = (p.pay_url || "").trim();
  const url = `${gate}${gate.includes("?") ? "&" : "?"}${qs(params)}`;
  const mode = p.slug_mode ?? WRAP.short;
  if (mode === WRAP.direct) return { url, short: url, key: "" };
  const { short, key } = await wrap(ctx, url, order.order_no, mode);
  return { url, short, key };
}

/** 长链接换成 /go/xxxxxx，跳转与二维码共用同一行记录。 */
export async function wrap(ctx: Ctx, target: string, orderNo: string, mode: number): Promise<{ short: string; key: string }> {
  for (let i = 0; i < 6; i++) {
    const key = nonce(6, ALNUM);
    try {
      await ctx.db.prepare("INSERT INTO slugs (key, target, order_no, mode, created_at, hits) VALUES (?, ?, ?, ?, ?, 0)").bind(key, target, orderNo, mode, ctx.now).run();
      return { short: `${ctx.base}/go/${key}`, key };
    } catch {
      continue; // key 撞车重试
    }
  }
  return { short: target, key: "" };
}

export interface Hop {
  target: string;
  mode: number;
  order_no: string;
}

export async function hop(db: D1Database, key: string): Promise<Hop | null> {
  const r = await db.prepare("SELECT target, mode, order_no FROM slugs WHERE key = ?").bind(key).first<Hop>();
  if (r) await db.prepare("UPDATE slugs SET hits = hits + 1 WHERE key = ?").bind(key).run();
  return r;
}

/**
 * 主动查单（用户在 Telegram 点「我已支付」时调用）。
 * 只查询订单绑定的通道，避免跨通道验证造成订单串用。
 */
export async function probe(ctx: Ctx, p: Provider, orderNo: string): Promise<boolean> {
  const api = (p.query_url || "").trim();
  if (!api) return false;
  const q: Record<string, string> = p.kind === "usdt" ? { merchantId: p.pid, orderNo } : { pid: p.pid, act: "order", out_trade_no: orderNo };
  const signed = { ...q, sign: await sign(q, p.secret, p.kind === "usdt" ? "usdt" : "lemon") };
  let data: Record<string, unknown>;
  try {
    out(ctx);
    const res = await fetch(api, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: qs(signed),
    });
    data = (await res.json()) as Record<string, unknown>;
  } catch {
    return false;
  }
  // 表单协议：status 1=未支付 2=已支付；USDT 协议使用 state/status 字符串
  const st = String(data.status ?? data.state ?? "");
  const no = String(data.out_trade_no ?? data.orderNo ?? "");
  if (no && no !== orderNo) return false;
  return st === "2" || st.toLowerCase() === "success" || st.toLowerCase() === "paid";
}

/** 回调验签入口：网关侧字段名固定，这里只保证「用这条通道自己的密钥算」。 */
export function verifier(p: Provider): (params: Record<string, string>) => Promise<boolean> {
  return (params) => checkSign(params, p.secret, p.kind === "usdt" ? "usdt" : "lemon");
}
