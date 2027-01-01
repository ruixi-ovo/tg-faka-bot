#!/usr/bin/env node
import fs from "node:fs";

const file = process.argv[process.argv.indexOf("--env-file") + 1] || "/etc/tg-faka-bot.env";
const values = Object.fromEntries(
  fs.readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/))
    .filter(Boolean)
    .map((match) => [match[1], match[2].trim().replace(/^"(.*)"$/, "$1")]),
);
const token = values.TELEGRAM_BOT_TOKEN?.trim();
const secret = values.WEBHOOK_SECRET?.trim();
const url = values.PUBLIC_URL?.replace(/\/+$/, "");
if (!token || !secret || !url) throw new Error("请先在 env 文件填写 TELEGRAM_BOT_TOKEN、WEBHOOK_SECRET 和 PUBLIC_URL");

async function call(method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!result.ok) throw new Error(`${method}: ${result.description || response.status}`);
  return result.result;
}

const me = await call("getMe", {});
await call("setWebhook", {
  url: `${url}/hook/tg`,
  secret_token: secret,
  allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"],
});
console.log(`webhook 已绑定到 ${url}/hook/tg`);
console.log(`机器人：@${me.username || "unknown"}`);
