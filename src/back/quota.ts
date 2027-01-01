/**
 * 后台「📉 额度」页：Cloudflare 免费档大概还剩多少，什么时候真得掏钱。
 *
 * 数据来自 kernel/meter.ts 的自记账（usage_daily + 当前 isolate 的零头），
 * 上限数字按官方文档写死：Workers Free 10 万请求/天、单次 10ms CPU、50 次外呼；
 * D1 Free 500 万行读 + 10 万行写/天、单库 500 MB；Workers Paid $5/月含 1,000 万请求
 * 与 3,000 万 CPU 毫秒，D1 付费含 250 亿行读 + 5,000 万行写/月。
 *
 * 页面只做三件事：今天的读数、按读数推的量级预估、档位对照。
 * 刻意不去猜 CPU 毫秒与被平台挡掉的请求——那两个只有官方面板有，写在这里就是编数字。
 */
import type { Ctx, Day } from "../model.ts";
import { flush, pending, utcDay } from "../kernel/meter.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { bar } from "./kit.ts";

/** 免费档（Workers Free + D1 Free）。 */
const FREE = { reqs: 100_000, sub: 50, reads: 5_000_000, writes: 100_000, crons: 5, dbMB: 500 };
/** Workers Paid：$5/月含的额度，超出部分按后面的单价计。 */
const PAID = { reqs: 10_000_000, cpuMs: 30_000_000, sub: 10_000, reads: 25_000_000_000, writes: 50_000_000, crons: 1000 };
/** cron 配的是「每 10 分钟一次」，跑满一天 144 次——这是「零流量也躲不掉」的固定开销。 */
const CRON_PER_DAY = 144;

/** usage_daily 的列名（sub_max）与 Day 的字段名（subMax）对不上，读出来在这里收敛一次。 */
interface Row {
  day: number;
  reqs: number;
  cron: number;
  reads: number;
  writes: number;
  sub_max: number;
  errs: number;
}
const shape = (r: Row): Day => ({ day: r.day, reqs: r.reqs, cron: r.cron, reads: r.reads, writes: r.writes, subMax: r.sub_max, errs: r.errs });
const used = (d: Day): number => d.reqs + d.cron;

/** 一万以下用千分位；万以上说「几万 / 几亿」，整数不带小数点。 */
const num = (x: number): string => {
  const v = Math.max(0, Math.round(x));
  if (v < 10_000) return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const unit = v < 100_000_000 ? 10_000 : 100_000_000;
  return `${(v / unit).toFixed(2).replace(/\.?0+$/, "")}${unit === 10_000 ? "万" : "亿"}`;
};

const pct = (n: number, cap: number): number => (cap > 0 ? (n / cap) * 100 : 0);
const show = (p: number): string => (p < 1 ? p.toFixed(2) : p.toFixed(1));

function gauge(label: string, use: number, cap: number, capText?: string, width = 10): string {
  const p = pct(use, cap);
  return `${p >= 80 ? "⚠️" : "　"}${label} ${num(use)}/${capText ?? num(cap)} ${bar(p, 100, width)} ${show(p)}%`;
}

/** 库里的一天 + 这个 isolate 还没写回去的零头（零头只可能落在今天）。 */
const merge = (a: Day | undefined, b: Day): Day => ({
  day: b.day,
  reqs: (a?.reqs ?? 0) + b.reqs,
  cron: (a?.cron ?? 0) + b.cron,
  reads: (a?.reads ?? 0) + b.reads,
  writes: (a?.writes ?? 0) + b.writes,
  subMax: Math.max(a?.subMax ?? 0, b.subMax),
  errs: (a?.errs ?? 0) + b.errs,
});

/** 东八区日期标签：账按 UTC 翻篇，人看的是北京时间的哪一天。 */
const dlabel = (d: number): string => new Date((d * 86_400 + 8 * 3_600) * 1000).toISOString().slice(5, 10);

export async function page(ctx: Ctx, uid: number): Promise<void> {
  // 先把这个 isolate 攒着的账写回去，页面才接近实时。之后本页面自己的几条查询会继续
  // 计入新的零头，所以读数是「已落库 + 刚被 flush 出去的那份」，不会因为这次打开而漏记。
  await flush(ctx.env.DB);

  const d0 = utcDay(ctx.now * 1000);
  const hist = await ctx.db
    .prepare("SELECT day,reqs,cron,reads,writes,sub_max,errs FROM usage_daily WHERE day >= ? ORDER BY day ASC")
    .bind(d0 - 7)
    .all<Row>();
  const since = (d0 - 7) * 86_400;
  const orders = await ctx.db.prepare("SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?").bind(since).first<{ n: number }>();
  const tabs = await ctx.db
    .prepare("SELECT (SELECT COUNT(*) FROM orders) AS o,(SELECT COUNT(*) FROM cards) AS c,(SELECT COUNT(*) FROM vouchers) AS v,(SELECT COUNT(*) FROM logs) AS l,(SELECT COUNT(*) FROM goods) AS g,(SELECT COUNT(*) FROM lotteries) AS t")
    .first<{ o: number; c: number; v: number; l: number; g: number; t: number }>();

  const days = hist.results.map(shape);
  const seen = new Map<number, Day>();
  for (const d of days) seen.set(d.day, d);
  const today = merge(seen.get(d0), pending());
  const reqsToday = used(today);
  const yday = seen.get(d0 - 1);

  // 均值只算「已经过完的整天」，否则拿半天流量去除整天会一路低估
  const done = days.filter((d) => d.day !== d0);
  const doneReqs = done.reduce((s, d) => s + used(d), 0);
  const avg = done.length ? doneReqs / done.length : 0;
  const winReqs = doneReqs + reqsToday;

  const L: string[] = ["📉 Cloudflare 额度", `今日 ${dlabel(d0)}（额度按 UTC 午夜重置，北京 08:00 翻篇）`, ""];
  L.push(gauge("请求", reqsToday, FREE.reqs, "100,000"));
  L.push(`　余 ${num(FREE.reqs - reqsToday)}次｜定时 ${today.cron}/${CRON_PER_DAY} 次`);
  L.push(gauge("D1 行读", today.reads, FREE.reads));
  L.push(gauge("D1 行写", today.writes, FREE.writes));
  L.push(gauge("单次外呼", today.subMax, FREE.sub, "50 次"));
  if (today.errs) L.push(`⚠️ 今日 ${today.errs} 次 Worker 内部异常（对外返回 500）`);

  // ---- 速率推算：把「已经用了多少」摊到一整天，而不是拿瞬时值吓人
  const frac = (ctx.now % 86_400) / 86_400;
  const proj = frac > 0.03 ? reqsToday / frac : 0;
  L.push("", "📈 预估");
  if (proj > 0) L.push(`　按今日速率全天约 ${num(proj)}请求（占免费档 ${show(pct(proj, FREE.reqs))}%）`);
  L.push(
    days.length
      ? `　有账的几天：${days.map((d) => `${dlabel(d.day)} ${num(used(d))}`).join("｜")}`
      : "　（还没有流量记账：攒够 20 次请求、或跑一次定时任务，才会落第一行）",
  );
  if (yday) L.push(`　昨日 ${num(used(yday))}请求`);
  // 没有「过完的整天」就不算放大倍数，否则会推出 10 万倍这种毫无意义的数
  if (avg) L.push(`　按整日均值 ${num(avg)}/天，免费档打满需流量放大到约 ${(FREE.reqs / avg).toFixed(0)} 倍`);

  // ---- 每笔成交的边际成本：站长真正想问的是「这点额度能卖多少单」
  const deals = orders?.n ?? 0;
  L.push("", "💰 能撑多少生意");
  if (deals > 0 && winReqs > 0) {
    const perDeal = winReqs / deals;
    L.push(`　近 8 天 ${num(winReqs)}请求 / ${deals} 笔成交 ≈ 每笔 ${perDeal.toFixed(0)} 请求`);
    L.push(`　免费档：约 ${num((FREE.reqs - CRON_PER_DAY) / perDeal)}笔/天（已扣掉 ${CRON_PER_DAY} 次定时任务）`);
    L.push(`　$5 档：约 ${num((PAID.reqs - CRON_PER_DAY) / perDeal)}笔/天，超出 1,000 万请求部分 $0.30/百万`);
  } else {
    L.push("　（近 8 天没有成交，算不出「每笔花多少请求」；出单后这行会自己填上）");
  }
  const t = tabs ?? { o: 0, c: 0, v: 0, l: 0, g: 0, t: 0 };
  L.push(`　库行数：订单 ${t.o}｜卡密 ${t.c}｜兑换码 ${t.v}｜留痕 ${t.l}｜商品 ${t.g}｜抽奖 ${t.t}（免费档单库上限 500 MB，占多少字节只有官方面板看得到）`);

  // ---- 档位对照
  L.push("", "🗂 档位对照");
  L.push(`　免费 $0：${num(FREE.reqs)}请求/天｜CPU 10ms/次｜外呼 ${FREE.sub}/次｜D1 ${num(FREE.reads)}读·${num(FREE.writes)}写/天｜单库 ${FREE.dbMB}MB｜cron ${FREE.crons} 个`);
  L.push(`　Workers Paid $5/月：含 ${num(PAID.reqs)}请求，超出 $0.30/百万｜CPU 含 ${num(PAID.cpuMs)}ms｜外呼 ${num(PAID.sub)}｜cron ${PAID.crons} 个`);
  L.push(`　D1 付费：含 ${num(PAID.reads)}行读·${num(PAID.writes)}行写/月，超出 $0.001／$1.00 每百万行，存储 $0.75/GB-月`);
  const hot = Math.max(pct(reqsToday, FREE.reqs), pct(today.writes, FREE.writes), pct(today.reads, FREE.reads));
  L.push("", hot >= 80 ? "⚠️ 有一项已用掉八成——建议现在就开 Workers Paid（$5 起步，量不到不会多收）" : "✅ 按今天的量，免费档远没到头，不用花钱");

  L.push("", "ℹ️ 这是 Worker 自己数出来的近似账：CPU 毫秒、被平台直接挡下的请求（错误 1027）不在里面，准确数字看控制台「账户分析 → Workers / D1」。零头最多差 20 请求 × 并发实例数。");

  await rewrite(ctx, uid, L.join("\n"), [line(tap("🔄 重新读账", "m.quota"), tap("📜 日志", "m.logs")), line(tap("🏠 控制台", "m.menu"))]);
}
