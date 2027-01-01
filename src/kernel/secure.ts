/**
 * 签名与随机数。
 *
 * Workers 的 crypto.subtle 支持非标准的 MD5（Cloudflare 为对接遗留支付网关保留），
 * 所以表单支付和 USDT 支付的 MD5 签名不用引第三方实现。
 *
 * 两套风格的区别只在拼尾和大小写：
 *   lemon：a=1&b=2 + key，小写
 *   usdt ：a=1&b=2&key=xxx，大写
 */

export type SignStyle = "lemon" | "usdt";

const MD5 = { name: "MD5" } as unknown as AlgorithmIdentifier;

export async function md5(s: string): Promise<string> {
  const buf = await crypto.subtle.digest(MD5, new TextEncoder().encode(s));
  let out = "";
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, "0");
  return out;
}

/** 参与签名的键值对：按 key 的 ASCII 升序，剔除空值与签名字段本身。 */
function pairs(params: Record<string, unknown>, style: SignStyle): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(params)) {
    if (style === "lemon" && (k === "sign" || k === "sign_type")) continue;
    if (style === "usdt" && k === "sign") continue;
    if (v === null || v === undefined) continue;
    const s = style === "usdt" ? String(v).trim() : String(v);
    // 易支付约定：空串与字面量 "0" 不入签
    if (style === "lemon" ? s === "" || s === "0" : s === "") continue;
    out.push([k, s]);
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

export async function sign(params: Record<string, unknown>, secret: string, style: SignStyle): Promise<string> {
  const body = pairs(params, style).map(([k, v]) => `${k}=${v}`).join("&");
  const raw = style === "usdt" ? `${body}&key=${secret}` : `${body}${secret}`;
  const hex = await md5(raw);
  return style === "usdt" ? hex.toUpperCase() : hex;
}

/**
 * 验签。
 *
 * 硬约束：secret 为空或仍是脚手架占位符时一律拒绝。每条通道必须使用自己的密钥验签。
 */
export async function checkSign(params: Record<string, string>, secret: string, style: SignStyle): Promise<boolean> {
  const given = String(params.sign ?? "").trim();
  if (!given) return false;
  if (!secret || /^(YOUR_API_KEY|CHANGE_ME|xxx+)$/i.test(secret.trim())) return false;
  const mine = await sign(params, secret, style);
  return given.toLowerCase() === mine.toLowerCase();
}

/** 去掉易混字符（I/O/0/1），人工抄写场景专用。 */
export const ALNUM = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const LOWER_UPPER = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function nonce(len: number, alphabet = ALNUM): string {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  let s = "";
  for (let i = 0; i < len; i++) s += alphabet[buf[i] % alphabet.length];
  return s;
}

/** 商户订单号：<yymmdd>-<6 base36>-<4 数字>，可读、可排序、无用户可控成分。 */
export function orderNo(now: number): string {
  const d = new Date((now + 8 * 3600) * 1000);
  const stamp = `${String(d.getUTCFullYear() % 100).padStart(2, "0")}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
  return `${stamp}-${nonce(6, "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")}-${nonce(4, "0123456789")}`;
}
