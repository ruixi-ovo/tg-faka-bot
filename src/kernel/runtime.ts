/**
 * 运行时上下文：把 env / 请求 / D1 / Bot 客户端收拢成一个 Ctx，
 * 所有业务模块只依赖 Ctx，不直接碰 env。
 */
import type { Ctx } from "../model.ts";
import { begin, watch } from "./meter.ts";
import { connect } from "./telegram.ts";

/** 站点基址：优先用显式配置的公网域名，否则退回当前请求的 origin。 */
export function publicBase(env: Env, req?: Request): string {
  const custom = (env.PUBLIC_URL ?? "").replace(/\/+$/, "");
  if (custom) return custom;
  if (req) return new URL(req.url).origin;
  return `https://${env.WORKER_NAME ?? "tg-faka-bot"}.workers.dev`;
}

/** 自建 Bot API / 冒烟测试的假接口都走这个口子，末尾不带斜杠。 */
export function apiBase(env: Env): string | undefined {
  const b = (env.TG_API_BASE ?? "").replace(/\/+$/, "");
  return b || undefined;
}

export function runtime(env: Env, req?: Request, bg?: (p: Promise<unknown>) => void, kind: "web" | "cron" = "web"): Ctx {
  const hook = bg ?? ((p) => p.catch(() => {}));
  // 计数要在建 ctx 之前起步：跨 UTC 午夜的第一笔得先把昨天的账落库
  const m = begin(kind, env.DB, hook);
  return {
    env,
    db: watch(env.DB, m),
    bot: connect(env.TELEGRAM_BOT_TOKEN, apiBase(env), () => {
      m.out++;
    }),
    base: publicBase(env, req),
    boss: Number(env.ADMIN_ID || 0),
    now: Math.floor(Date.now() / 1000),
    m,
    bg: hook,
  };
}

/** Webhook 与后台动作都要用的安全开关。 */
export function isBoss(ctx: Ctx, uid: number): boolean {
  return ctx.boss > 0 && uid === ctx.boss;
}

/** 出站链接里的 bot 用户名（客服、付款跳转回聊天用）。 */
export function botHandle(ctx: Ctx): string {
  return (ctx.env.BOT_USERNAME ?? "").replace(/^@/, "");
}
