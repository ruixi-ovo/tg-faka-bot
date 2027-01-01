import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../src/index.ts";
import { applyMigrations } from "./migrate.ts";
import { SqliteD1 } from "./sqlite.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.PORT || 8787);
const databasePath = path.resolve(process.env.SQLITE_PATH || path.join(ROOT, "data", "tg-faka-bot.sqlite"));
const migrationsDir = path.resolve(process.env.MIGRATIONS_DIR || path.join(ROOT, "migrations"));
const databaseDir = path.dirname(databasePath);
fs.mkdirSync(databaseDir, { recursive: true });

const sqlite = new DatabaseSync(databasePath);
sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
applyMigrations(sqlite, migrationsDir);
const db = new SqliteD1(sqlite) as unknown as D1Database;

const env = {
  DB: db,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || "",
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || "",
  ADMIN_ID: process.env.ADMIN_ID || "0",
  TG_API_BASE: process.env.TG_API_BASE || "",
  ORDER_TIMEOUT_SECONDS: process.env.ORDER_TIMEOUT_SECONDS || "900",
  BOT_USERNAME: process.env.BOT_USERNAME || "",
  PUBLIC_URL: process.env.PUBLIC_URL || `http://127.0.0.1:${port}`,
  WORKER_NAME: process.env.WORKER_NAME || "tg-faka-bot",
} as unknown as Env;

const execution = {
  waitUntil(promise: Promise<unknown>) {
    promise.catch((error) => console.error("background task failed", error));
  },
} as unknown as ExecutionContext;

const toRequest = async (req: http.IncomingMessage): Promise<Request> => {
  const origin = env.PUBLIC_URL || `http://127.0.0.1:${port}`;
  const url = new URL(req.url || "/", origin);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  return new Request(url, { method: req.method, headers, body: body && new Uint8Array(body) });
};

const sendResponse = async (res: http.ServerResponse, response: Response): Promise<void> => {
  const body = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  try {
    const request = await toRequest(req);
    await sendResponse(res, await worker.fetch(request, env, execution));
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end("internal error");
  }
});

server.listen(port, "0.0.0.0", () => console.log(`tg-faka-bot listening on :${port}`));

const shutdown = () => {
  server.close(() => {
    sqlite.close();
    process.exit(0);
  });
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

setInterval(() => {
  worker.scheduled({} as ScheduledController, env, execution).catch((error) => console.error("scheduled task failed", error));
}, Number(process.env.CRON_INTERVAL_MS || 600_000)).unref();
