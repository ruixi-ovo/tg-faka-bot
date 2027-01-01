/**
 * 额度自记账（后台「📉 额度」页的数据源）。
 *
 * Workers 读不到自己的账单——当日请求数、CPU 毫秒只存在于官方面板与 GraphQL API，
 * 想在本机看就得再存一个 API Token。这里换成零凭据的近似账：在三个必经出口数数
 * （入站请求、外呼 fetch、D1 语句的 meta.rows_read / rows_written），先攒在 isolate，
 * 攒够 20 次请求或跑一次定时任务才落一行 usage_daily。
 *
 * 为什么不每请求写一行：这是发卡机器人，量本来不大，「为了盯额度反而多吃额度」是本末倒置。
 * 代价说清楚：最多丢 (20 − 1) 次请求 × 每个 isolate 的账，所以页面标的是近似值。
 *
 * 读不到的东西没有硬凑：单次 CPU 毫秒（免费档 10 ms 那条线）、被平台直接挡下的
 * 1027/1029 请求，都不在这份账里，页面上如实写明去哪看。
 */
import type { Ctx, Day, Tick } from "../model.ts";

/** 攒够这么多次 invocation 才落库一次。 */
const BATCH = 20;

/** 额度按 UTC 午夜重置，所以日界线必须跟着 UTC，不能跟后台显示的北京时间。 */
export const utcDay = (ms = Date.now()): number => Math.floor(ms / 86400000);

const blank = (day: number): Day => ({ day, reqs: 0, cron: 0, reads: 0, writes: 0, subMax: 0, errs: 0 });

let acc: Day = blank(utcDay());

/** 一次 invocation 的局部计数（并发请求各数各的，sub_max 才是准的）。 */
export function tick(): Tick {
  return { out: 0, d1: 0 };
}

/** 记账开始：按触发器类型计一次请求，顺手处理跨天翻账。 */
export function begin(kind: "web" | "cron", db: D1Database, bg: (p: Promise<unknown>) => void): Tick {
  const t = tick();
  const d = utcDay();
  if (d !== acc.day) bg(send(db, steal(d)));
  if (kind === "cron") acc.cron++;
  else acc.reqs++;
  return t;
}

/** 一次外呼（Telegram / 支付网关）。D1、KV 属内部子请求，走 watch 里那条线。 */
export function out(ctx: Ctx): void {
  ctx.m.out++;
}

/** invocation 结束：把这次的外呼峰值记进当天，够一批就落库。 */
export function done(ctx: Ctx): void {
  if (ctx.m.out > acc.subMax) acc.subMax = ctx.m.out;
  if (acc.reqs + acc.cron >= BATCH) ctx.bg(send(ctx.env.DB, steal(utcDay())));
}

/** Worker 自己抛异常（返回 500 那一支）：错误不多，立刻落库免得被批次攒掉。 */
export function fail(ctx: Ctx): void {
  acc.errs++;
  ctx.bg(send(ctx.env.DB, steal(utcDay(), true)));
}

/** 强制落库，给定时任务和额度页用：让页面上的数尽量接近实时。 */
export function flush(db: D1Database): Promise<void> {
  return send(db, steal(utcDay(), true));
}

/** 摘走当前账本并换新，跨天时旧账整块带走（否则会写进新的一天）。 */
function steal(day: number, force = false): Day | null {
  const a = acc;
  const busy = a.reqs + a.cron + a.reads + a.writes + a.errs > 0;
  if (a.day === day && a.reqs + a.cron < BATCH && !(force && busy)) return null;
  acc = blank(day);
  return busy ? a : null;
}

/** 累加写一行。这条语句自己不计入账本（走的是没包装的 env.DB），否则越记越多。 */
async function send(db: D1Database, a: Day | null): Promise<void> {
  if (!a) return;
  await db
    .prepare(
      `INSERT INTO usage_daily (day, reqs, cron, reads, writes, sub_max, errs, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET reqs = reqs + excluded.reqs, cron = cron + excluded.cron,
         reads = reads + excluded.reads, writes = writes + excluded.writes,
         sub_max = MAX(sub_max, excluded.sub_max), errs = errs + excluded.errs, updated_at = excluded.updated_at`,
    )
    .bind(a.day, a.reqs, a.cron, a.reads, a.writes, a.subMax, a.errs, Math.floor(Date.now() / 1000))
    .run()
    .catch(() => {});   // 记账失败不能拖垮业务；最坏是这一页数字偏小
}

/** 还没落库的零头，给额度页并入今日读数（只覆盖当前 isolate，所以是下限）。 */
export const pending = (): Day => ({ ...acc });

/** 只问「攒了多少次请求」，控制台首页那一行用，省得把整个 Day 拖过去。 */
export const queued = (): number => acc.reqs + acc.cron;

/**
 * 包一层 D1：数语句条数（内部子请求）并把 meta 里的行读/行写累加。
 *
 * first() 本来不返回 meta，所以改走 all() 取第一条——D1 内部本来就是这么实现的，
 * 语义不变，只是让我们看得见这行查询花了多少行读。
 */
export function watch(db: D1Database, t: Tick): D1Database {
  const add = (m?: { rows_read?: number; rows_written?: number }) => {
    t.d1++;
    if (!m) return;
    acc.reads += m.rows_read ?? 0;
    acc.writes += m.rows_written ?? 0;
  };
  // $ 是里面那条真语句：ctx.db.batch() 收到的必须是真 prepared statement，不能是包装壳
  type Shell = { $: D1PreparedStatement; bind: (...v: unknown[]) => Shell } & Record<string, unknown>;
  const wrap = (s: D1PreparedStatement): Shell => {
    const shell: Shell = {
      $: s,
      bind: ((...v: unknown[]) => wrap(s.bind(...(v as never[])))) as Shell["bind"],
      run: async () => {
        const r = await s.run();
        add(r.meta as { rows_read?: number; rows_written?: number });
        return r;
      },
      all: async () => {
        const r = await s.all();
        add(r.meta as { rows_read?: number; rows_written?: number });
        return r;
      },
      first: async () => {
        const r = await s.all();
        add(r.meta as { rows_read?: number; rows_written?: number });
        return r.results[0] ?? null;
      },
      raw: async () => {
        const r = await s.raw();
        t.d1++;
        return r;
      },
    };
    return shell;
  };
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)) as unknown as D1PreparedStatement,
    batch: async (list: D1PreparedStatement[]) => {
      const real = list.map((x) => ((x as unknown as Shell).$ ?? x) as D1PreparedStatement);
      const rs = await db.batch(real);
      for (const r of rs) add(r.meta as { rows_read?: number; rows_written?: number });
      return rs;
    },
  } as unknown as D1Database;
}
