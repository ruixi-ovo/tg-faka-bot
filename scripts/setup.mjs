/**
 * 一次性把密钥推上 Workers 并绑定 Telegram webhook。
 *
 * 密钥只从 .dev.vars 读、只通过 stdin 交给 wrangler：不出现在命令行参数里，
 * 不打印到终端，也不写进任何日志。这样即使把这段输出贴给他人也不会泄露。
 *
 * 用法：
 *   1. 把机器人 token 填进 .dev.vars：TELEGRAM_BOT_TOKEN="123456:ABC..."
 *   2. node scripts/setup.mjs --url https://你的-worker.workers.dev
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WR = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const VARS = path.join(ROOT, ".dev.vars");
const DEFAULT_URL = "";

const urlArg = process.argv.indexOf("--url");
const BASE = (urlArg > 0 ? process.argv[urlArg + 1] : process.env.WORKER_URL || DEFAULT_URL).replace(/\/+$/, "");
if (!BASE) {
  console.log("请用 --url https://你的-worker.workers.dev 指定 Worker 地址。\n例如：npm run setup -- --url https://tg-faka-bot.example.workers.dev");
  process.exit(1);
}
const HOOK = `${BASE}/hook/tg`;

function readVars() {
  if (!fs.existsSync(VARS)) return {};
  const out = {};
  for (const raw of fs.readFileSync(VARS, "utf8").split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  }
  return out;
}

function appendVars(text) {
  fs.appendFileSync(VARS, text, "utf8");
}

/** 把值通过 stdin 交给 wrangler，argv 里只有变量名。 */
function putSecret(name, value) {
  const r = spawnSync(process.execPath, [WR, "secret", "put", name], { cwd: ROOT, input: value, encoding: "utf8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.status !== 0) throw new Error(`secret put ${name} 失败：${out.trim().split("\n").slice(-3).join(" ")}`);
  return /Success|Upload/i.test(out);
}

async function api(token, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
}

const vars = readVars();
const token = (vars.TELEGRAM_BOT_TOKEN || "").trim();
if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
  console.log('先把机器人 token 写进 .dev.vars，形如：\n  TELEGRAM_BOT_TOKEN="123456:ABC-DEF..."\n（找 @BotFather 拿，写好的 .dev.vars 已被 gitignore，不会提交）');
  process.exit(1);
}

let secret = (vars.WEBHOOK_SECRET || "").trim();
if (!secret) {
  secret = crypto.randomBytes(24).toString("hex");
  appendVars(`\n# 由 setup 脚本生成，用于校验来源真的是 Telegram\nWEBHOOK_SECRET="${secret}"\n`);
  console.log("已生成 WEBHOOK_SECRET 并写入 .dev.vars");
}

const me = await api(token, "getMe", {});
if (!me.ok) {
  console.log(`token 不被 Telegram 接受：${me.description ?? "未知错误"}`);
  process.exit(1);
}
console.log(`机器人：@${me.result?.username}（ID ${me.result?.id}）`);

putSecret("TELEGRAM_BOT_TOKEN", token);
putSecret("WEBHOOK_SECRET", secret);
console.log("两个密钥已上传（值没有经过命令行参数）");

const set = await api(token, "setWebhook", {
  url: HOOK,
  secret_token: secret,
  allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
  drop_pending_updates: false,
});
console.log(set.ok ? `webhook 已指向 ${HOOK}` : `webhook 设置失败：${set.description ?? JSON.stringify(set)}`);
if (!set.ok) process.exit(1);

const info = await api(token, "getWebhookInfo", {});
const w = info.result ?? {};
console.log(`订阅事件：${(w.allowed_updates ?? []).join(", ") || "（无）"}`);
if (!(w.allowed_updates ?? []).includes("chat_member")) {
  console.log("⚠️ 没有订阅 chat_member，拉群型商品不会自动完成，请重跑本脚本");
}
if (!(w.allowed_updates ?? []).includes("my_chat_member")) {
  console.log("⚠️ 没有订阅 my_chat_member，机器人认不出自己进了哪些群，建抽奖时就没法点群名，请重跑本脚本");
}
if (w.last_error_message) console.log(`⚠️ 最近一次投递错误：${w.last_error_message}`);

const cfg = fs.readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8");
const admin = (cfg.match(/"ADMIN_ID"\s*:\s*"([^"]*)"/) ?? [])[1] ?? "";
if (!admin || admin === "0") {
  console.log(`\n还差一步：把 wrangler.jsonc 里的 ADMIN_ID 改成你的 Telegram 用户 ID（给 @userinfobot 发条消息就能查到），然后 npx wrangler deploy`);
  console.log("这一步不能省：默认 0 意味着谁都进不了后台，商品和通道也就没法配。");
}

console.log(`
支付网关里要填的回调地址（一条通道一个，:code 就是后台里那条通道的 code）：
  ${BASE}/hook/<code>
付款完跳转页：${BASE}/paid/<订单号>
在线货架：  ${BASE}/shop`);
console.log(`后台自检入口：给 @${me.result?.username} 发 /admin（需要先是 ADMIN_ID）`);
