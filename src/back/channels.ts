/**
 * 后台：支付通道。
 *
 * 密钥只写入、从不回显，只显示「已设置 / 末 4 位」。
 */
import type { Ctx, Provider } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { report } from "../kernel/persist.ts";
import { expireAfter, noticeOn, payOrder, setExpireAfter, setNoticeOn, setPayOrder, setPayPerRow } from "../kernel/prefs.ts";
import { WRAP, drop, lookup, move, onAir, save, switchOn } from "../trade/billing.ts";
import type { ProviderPatch } from "../trade/billing.ts";
import { pnum } from "./kit.ts";
import { define, start } from "./flow.ts";

const FIELDS: Array<{ slug: string; col: keyof Provider; ask: string; secret?: boolean; opt?: boolean }> = [
  { slug: "label", col: "label", ask: "给用户看的通道名称，例如「支付宝」「USDT-TRC20」。" },
  { slug: "sub", col: "sub_type", ask: "易支付协议里的 type 值（alipay / wxpay / qqpay / usdt）。USDT 独立通道可发「跳过」。", opt: true },
  { slug: "mid", col: "pid", ask: "商户 ID（pid / merchantId）。" },
  { slug: "key", col: "secret", ask: "商户密钥。只在本地比对，不会再次显示出来。", secret: true, opt: true },
  { slug: "gate", col: "pay_url", ask: "收银台地址，一般以 submit.php 结尾；USDT 通道填网关首页。" },
  { slug: "api", col: "query_url", ask: "查单接口地址（api.php / mapi.php），留空则「重新核对」只能等回调。", opt: true },
  { slug: "wallet", col: "watch_addr", ask: "USDT 收款地址（仅 usdt 类通道需要），其它发「跳过」。", opt: true },
  { slug: "chain", col: "chain", ask: "公链标识，例如 TRX / ETH / USDT。", opt: true },
];

export async function channels(ctx: Ctx, uid: number): Promise<void> {
  const all = await ctx.db.prepare("SELECT code,label,kind,is_on,pid,secret,pay_url,watch_addr FROM providers ORDER BY COALESCE(rank, id) ASC, id ASC").all<Provider>();
  const live = await onAir(ctx.db);
  const body = [
    "💳 支付通道",
    "",
    "✅ 表示配置完整且已开启，会被用户看到；",
    "🚫 表示缺密钥/缺地址，即使开关打开也不会出现在收银台。",
    "",
    ...all.results.map((p) => {
      const mark = !p.is_on ? "⚫" : live.some((x) => x.code === p.code) ? "✅" : "🚫";
      return `${mark} ${p.label || p.code}　${p.kind === "usdt" ? "USDT 独立协议" : "易支付协议"}`;
    }),
    all.results.length ? "" : "（还没有通道，点「新增」建一条）",
  ].join("\n");
  const rows = all.results.map((p) =>
    line(tap(`${p.is_on ? "🟢" : "⚫"} ${p.label || p.code}`, `m.ch.${p.code}`), tap("▲", `m.chup.${p.code}`), tap("▼", `m.chdn.${p.code}`), tap("🗑", `m.chdel.${p.code}`)),
  );
  rows.push(line(tap("➕ 新增通道", "m.chnew"), tap("🔢 每行几个", "m.chperrow")));
  rows.push(line(tap("🔀 显示顺序", "m.chorder"), tap("🏠 控制台", "m.menu")));
  await rewrite(ctx, uid, body, rows);
}

const WRAP_ZH: Record<number, string> = { [WRAP.direct]: "直链（把上游长 URL 直接发出去）", [WRAP.short]: "短链跳转", [WRAP.qr]: "短链 + 二维码页" };

export async function oneChannel(ctx: Ctx, uid: number, code: string): Promise<void> {
  const p = await lookup(ctx.db, code);
  if (!p) {
    await rewrite(ctx, uid, "通道不存在。", [line(tap("⬅️ 返回", "m.pay"))]);
    return;
  }
  const timeout = await expireAfter(ctx, code);
  const secs = await ctx.db.prepare("SELECT v FROM options WHERE k = ?").bind(`pay.timeout.${code}`).first<{ v: string }>();
  const rows = [
    ...FIELDS.map((f) => line(tap(`✏️ ${labelOf(f.col)}`, `m.chf.${code}.${f.slug}`))),
    line(tap(p.is_on ? "🟢 已启用" : "⚫ 已停用", `m.choff.${code}`), tap(`🔗 ${WRAP_ZH[p.slug_mode ?? WRAP.short]}`, `m.chwrap.${code}`)),
    line(tap(await noticeOn(ctx.db, code) ? "📢 付款须知：显示" : "📢 付款须知：隐藏", `m.chnotice.${code}`)),
    line(tap(`⏳ 订单时限：${secs ? `${timeout} 秒` : "跟随全局"}`, `m.ctimeout.${code}`)),
    line(tap("⬅️ 通道列表", "m.pay"), tap("🏠 控制台", "m.menu")),
  ];
  await rewrite(ctx, uid, render(p, timeout), rows);
}

function render(p: Provider, timeout: number): string {
  const tail = (s: string) => (s.length > 4 ? `…${s.slice(-4)}` : "已设置");
  return [
    `💳 ${p.label || p.code}`,
    "",
    `代号：${p.code}`,
    `协议：${p.kind === "usdt" ? "USDT 独立签名（大写 + &key=）" : "易支付（小写 + 拼尾）"}`,
    `通道类型：${p.sub_type || "-"}`,
    `商户 ID：${p.pid || "未填"}`,
    `密钥：${p.secret ? tail(p.secret) : "未填"}`,
    `收银台：${p.pay_url || "未填"}`,
    `查单接口：${p.query_url || "未填（只能等回调）"}`,
    p.kind === "usdt" ? `收款地址：${p.watch_addr || "未填"}` : "",
    p.kind === "usdt" ? `公链：${p.chain || "TRX"}` : "",
    `链接形态：${WRAP_ZH[p.slug_mode ?? WRAP.short]}`,
    `订单时限：${timeout} 秒`,
    "",
    p.secret && /^(YOUR_API_KEY|CHANGE_ME|xxx+)$/i.test(p.secret) ? "⚠️ 密钥还是脚手架占位值，这种通道不会开放给用户。" : "",
  ]
    .filter(Boolean)
    .join("\n");
}

const ZH_FIELDS: Record<string, string> = {
  label: "名称",
  sub_type: "支付类型",
  pid: "商户 ID",
  secret: "密钥",
  pay_url: "收银台地址",
  query_url: "查单地址",
  watch_addr: "收款地址",
  chain: "公链",
};
const labelOf = (c: keyof Provider) => ZH_FIELDS[c as string] ?? String(c);

/** m.chf.<code>.<slug> —— 字段修改走向导 */
export async function editField(ctx: Ctx, uid: number, code: string, slug: string): Promise<void> {
  const f = FIELDS.find((x) => x.slug === slug);
  if (!f) return oneChannel(ctx, uid, code);
  await start(ctx, uid, "ch.field", `${code}.${slug}`, f.ask);
}

define({
  id: "ch.field",
  title: "✏️ 修改通道字段",
  steps: [{ k: "v", ask: "把新值发给我。", kind: "text", opt: true }],
  async done(ctx, uid, got, arg) {
    const [code, slug] = arg.split(".");
    const f = FIELDS.find((x) => x.slug === slug);
    if (!f || !code) return "字段不认识，未修改。";
    if (got.v === "" && !f.opt) return "这一项不能为空。";
    const patch = { code, [f.col]: got.v } as ProviderPatch;
    await save(ctx.db, patch);
    await report(ctx, `[通道] ${code}.${String(f.col)} 已更新${f.secret && got.v ? "（密钥已覆盖）" : ""}`, "channel.edit");
    await oneChannel(ctx, uid, code);
    return undefined;
  },
});

export async function toggleChannel(ctx: Ctx, uid: number, code: string): Promise<void> {
  const p = await lookup(ctx.db, code);
  if (!p) return;
  await switchOn(ctx.db, code, !p.is_on);
  await oneChannel(ctx, uid, code);
}

export async function swap(ctx: Ctx, uid: number, code: string, dir: -1 | 1): Promise<void> {
  const ok = await move(ctx.db, code, dir);
  await channels(ctx, uid);
  if (!ok) await rewrite(ctx, uid, "已经到顶/到底了。", [line(tap("⬅️ 通道列表", "m.pay"))]);
}

export async function cycleWrap(ctx: Ctx, uid: number, code: string): Promise<void> {
  const p = await lookup(ctx.db, code);
  if (!p) return;
  const next = ((p.slug_mode ?? WRAP.short) + 1) % 3;
  await save(ctx.db, { code, slug_mode: next });
  await oneChannel(ctx, uid, code);
}

export async function flipNotice(ctx: Ctx, uid: number, code: string): Promise<void> {
  const p = await lookup(ctx.db, code);
  if (!p) return;
  await setNoticeOn(ctx.db, code, !(await noticeOn(ctx.db, code)));
  await oneChannel(ctx, uid, code);
}

define({
  id: "ch.timeout",
  title: "⏳ 订单时限",
  steps: [{ k: "v", ask: "这笔通道从下单到关闭的秒数，例如 900（15 分钟）。发「跳过」恢复跟随全局。", kind: "num", opt: true }],
  async done(ctx, uid, got, arg) {
    if (got.v === "") {
      await ctx.db.prepare("DELETE FROM options WHERE k = ?").bind(`pay.timeout.${arg}`).run();
      return `通道 ${arg} 已改为跟随全局时限。`;
    }
    const secs = Math.max(60, Math.min(86400, pnum(got.v, 900)));
    await setExpireAfter(ctx.db, arg, secs);
    return `通道 ${arg} 的时限已设为 ${secs} 秒（${Math.round(secs / 60)} 分钟）。`;
  },
});

/** 新增通道：代号 → 名称 → 协议 */
define({
  id: "ch.new",
  title: "➕ 新增支付通道",
  steps: [
    { k: "code", ask: "通道代号，只能用小写字母数字下划线，例如 alipay、usdt_trc。它会出现在回调地址里。" },
    { k: "label", ask: "给用户看的名称，例如「支付宝」。" },
    { k: "kind", ask: "协议类型：填 lemon（表单支付）或 usdt（USDT 独立签名）。" },
  ],
  async done(ctx, uid, got) {
    const code = got.code.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (!code) return "代号不合法。";
    if (await lookup(ctx.db, code)) return `代号 ${code} 已经存在了。`;
    const kind = got.kind.toLowerCase().startsWith("u") ? "usdt" : "lemon";
    await save(ctx.db, { code, label: got.label, kind, sub_type: kind === "usdt" ? "" : code, is_on: 0, slug_mode: WRAP.short });
    await report(ctx, `[通道] 新增 ${code}（${kind}），记得补商户 ID 与密钥`, "channel.new");
    await oneChannel(ctx, uid, code);
    return undefined;
  },
});

export async function delChannel(ctx: Ctx, uid: number, code: string): Promise<void> {
  await rewrite(ctx, uid, `删除通道 ${code}？\n\n历史订单里的通道名会保留，只是不再出现在收银台。`, [
    line(tap("✅ 确认删除", `m.chdel.go.${code}`), tap("↩️ 取消", "m.pay")),
  ]);
}

export async function delChannelGo(ctx: Ctx, uid: number, code: string): Promise<void> {
  await drop(ctx.db, code);
  await report(ctx, `[通道] ${code} 已删除（操作者 ${uid}）`, "channel.del");
  await channels(ctx, uid);
}

/** 前台每行显示几个支付按钮 */
define({
  id: "ch.perrow",
  title: "🔢 收银台每行按钮数",
  steps: [{ k: "v", ask: "填 1–4 之间的数字。", kind: "num" }],
  async done(ctx, uid, got) {
    await setPayPerRow(ctx.db, pnum(got.v, 2));
    return `收银台每行显示 ${pnum(got.v, 2)} 个通道。`;
  },
});

/** 通道展示顺序（逗号分隔的代号） */
define({
  id: "ch.order",
  title: "🔀 收银台顺序",
  steps: [{ k: "v", ask: "按想要的顺序把通道代号发给我，逗号或空格分隔；没提到的排后面。发「跳过」恢复按通道列表顺序。", kind: "text", opt: true }],
  async done(ctx, uid, got) {
    await setPayOrder(ctx.db, got.v.replace(/[\s，]+/g, ",").replace(/^,+|,+$/g, ""));
    const now = await payOrder(ctx.db);
    return now ? `收银台顺序：${now}` : "已恢复按通道列表顺序显示。";
  },
});

export function perRowFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "ch.perrow");
}
export function orderFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "ch.order");
}
export function timeoutFlow(ctx: Ctx, uid: number, code: string): Promise<boolean> {
  return start(ctx, uid, "ch.timeout", code);
}
export function newFlow(ctx: Ctx, uid: number): Promise<boolean> {
  return start(ctx, uid, "ch.new");
}
