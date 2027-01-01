/**
 * Worker 入口。
 *
 * 只有两个触发器：
 *   fetch     —— Telegram webhook、支付回调、短链、二维码、结果页、web 货架
 *   scheduled —— 每 10 分钟收一次超时订单、撤销过期入群链接、推进到点的抽奖、清掉过期的限流/会话/短链
 *
 * Worker 不能常驻，所有等待都变成「状态落库 + 事件驱动 + 定时兜底」，
 * 这样多实例部署也不会互相踩状态。
 */
import { runtime } from "./kernel/runtime.ts";
import { done, fail, flush } from "./kernel/meter.ts";
import { expireAfter } from "./kernel/prefs.ts";
import { list as providers } from "./trade/billing.ts";
import { reap } from "./trade/order.ts";
import { sweep as lotSweep } from "./trade/lottery.ts";
import { route } from "./web/http.ts";
import { prune } from "./web/members.ts";

export default {
  async fetch(req: Request, env: Env, execution: ExecutionContext): Promise<Response> {
    const ctx = runtime(env, req, (p) => {
      execution.waitUntil(p.catch(() => {}));
    });
    try {
      return await route(req, ctx);
    } catch (e) {
      fail(ctx);
      const now = Math.floor(Date.now() / 1000);
      await ctx.db
        .prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)")
        .bind("http.error", `${req.method} ${new URL(req.url).pathname} → ${(e as Error).message}`.slice(0, 800), now)
        .run()
        .catch(() => {});
      return new Response("internal error", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
    } finally {
      done(ctx);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, execution: ExecutionContext): Promise<void> {
    const ctx = runtime(env, undefined, (p) => {
      execution.waitUntil(p.catch(() => {}));
    }, "cron");

    let closed = 0;
    for (const p of await providers(ctx.db)) {
      if (p.is_on) closed += await reap(ctx.db, ctx.now - (await expireAfter(ctx, p.code)));
    }
    closed += await reap(ctx.db, ctx.now - 86400);
    const links = await prune(ctx, 20);
    // 抽奖只有两种情况需要定时任务：到点开奖、上一批奖品没搬完。没有抽奖时这条查询返回 0 行。
    const lots = await lotSweep(ctx);

    // 限流桶和向导草稿只用十几分钟，留着只会让 D1 体积无意义增长
    await ctx.db.prepare("DELETE FROM limits WHERE expires_at < ?").bind(ctx.now).run();
    await ctx.db.prepare("DELETE FROM sessions WHERE updated_at < ?").bind(ctx.now - 86400).run();
    await ctx.db.prepare("DELETE FROM slugs WHERE created_at < ?").bind(ctx.now - 604800).run();
    // 额度账一行一天，90 天足够算均值与趋势，再老的对「还剩多少」没有意义
    await ctx.db.prepare("DELETE FROM usage_daily WHERE day < ?").bind(Math.floor(ctx.now / 86400) - 90).run();
    // 「谁在刷」这类留痕只留 30 天：够事后追查一批爆破，又不会让 logs 无限长
    await ctx.db.prepare("DELETE FROM logs WHERE kind IN ('limit','tg.probe','tg.redeem_fail') AND created_at < ?").bind(ctx.now - 2592000).run();

    if (closed || links || lots) {
      await ctx.db
        .prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)")
        .bind("cron.sweep", `关闭超时订单 ${closed} 笔，撤销过期入群链接 ${links} 条，推进抽奖 ${lots} 场`, ctx.now)
        .run();
    }

    // 每 10 分钟一次的定时任务是天然的「结账时刻」：先记下本次外呼峰值，再把攒着的账强制落库。
    // 这样即使 isolate 被回收，最多也只丢这一轮之前的零头，额度页看到的数字不会长期滞后。
    done(ctx);
    await flush(ctx.env.DB);
  },
};
