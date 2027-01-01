/**
 * 机密项声明。
 *
 * TELEGRAM_BOT_TOKEN 与 WEBHOOK_SECRET 用 `wrangler secret put` 写入，
 * 不进 wrangler.jsonc、不进仓库，所以 wrangler types 生成的 Env 里没有它们，
 * 在这里手工并入同一个全局 Env 接口（本地开发放 .dev.vars）。
 * 其它非机密配置（ADMIN_ID / BOT_USERNAME / PUBLIC_URL / WORKER_NAME /
 * ORDER_TIMEOUT_SECONDS）由 wrangler types 从 wrangler.jsonc 自动生成，不要手写。
 */
interface Env {
  TELEGRAM_BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
}
