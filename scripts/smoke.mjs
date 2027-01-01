/**
 * 端到端冒烟测试（本地）。
 *
 * 它不测「函数返回值对不对」，而是把真的 Worker 跑起来，用假 Telegram 接口 + 真 D1，
 * 从外部打 HTTP 请求验证四条要命的不变量：
 *   1. 回调验签只认这条通道的密钥，订单绑定的通道不符直接拒（审计发现的问题）
 *   2. 重复回调不会双发；链上交易号重放不会二次入账
 *   3. 兑换码跨商品不可用、用过不可复用
 *   4. 拉群订单要等 chat_member 才完成，链接同时撤销
 *
 * 用法（默认端口可用环境变量覆盖）：
 *   node scripts/smoke.mjs
 * 脚本会自己起 wrangler dev 和一个假 Bot API，跑完全部关掉。
 */
import { spawn, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WR = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
const DB = "tg-faka-bot";
const APP_PORT = Number(process.env.SMOKE_PORT || 8791);
const TG_PORT = Number(process.env.SMOKE_TG_PORT || 8899);
const BASE = `http://127.0.0.1:${APP_PORT}`;
const TOKEN = "999:smoketoken";
const WH_SECRET = "smokewhsecret";
const BOSS = 1000;
const RMB_KEY = "rmb-smoke-key";
const USDT_KEY = "usdt-smoke-key";
const WALLET = "TSmokeWatchAddr777";

const now = Math.floor(Date.now() / 1000);
let pass = 0;
const fails = [];
function check(name, ok, detail = "") {
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fails.push(name);
    console.log(`  ❌ ${name}${detail ? `　${String(detail).slice(0, 200)}` : ""}`);
  }
}

// ---------------------------------------------------------------- 签名（照协议独立实现一遍，不复用被测代码）

function md5(s, upper) {
  const h = crypto.createHash("md5").update(s, "utf8").digest("hex");
  return upper ? h.toUpperCase() : h;
}
function signed(params, key, style) {
  const list = Object.entries(params)
    .filter(([k, v]) => (style === "lemon" ? k !== "sign" && k !== "sign_type" : k !== "sign") && v !== null && v !== undefined && String(v) !== "" && (style === "lemon" ? String(v) !== "0" : true))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${String(v).trim()}`);
  params.sign = style === "usdt" ? md5(`${list.join("&")}&key=${key}`, true) : md5(`${list.join("") ? list.join("&") : ""}${key}`, false);
  return params;
}

// ---------------------------------------------------------------- 假 Telegram

const sent = [];
let midSeq = 1000;
/** 抽奖要模拟「这人从没私聊过机器人」：303 的私信默认发不出去，用例里等他 /start 之后再放开。 */
let noDm303 = true;
let noDm306 = false;
/** 306 只模拟「发货那条私信失败」，后续提示消息仍允许发出，方便验证待补发文案。 */
/** 机器人「在群里」的名单：getChat 只查得到这里的群，用来验建抽奖前的事前确认。用例里按需增删。 */
const inChats = new Map();
const tg = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const method = (req.url || "").split("/").pop() || "";
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      body = { multipart: true, raw: raw.slice(0, 200) };
    }
    sent.push({ method, body });
    // 303 = 「从没私聊过机器人」的人：Telegram 对这种私信回 chat not found，抽奖得把奖挂起来
    if (method === "sendMessage" && ((Number(body.chat_id) === 303 && noDm303) || (Number(body.chat_id) === 306 && noDm306 && String(body.text ?? "").includes("你的卡密")))) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error_code: 400, description: "chat not found" }));
      return;
    }
    let result;
    if (method === "getMe") result = { id: 555, is_bot: true, first_name: "SmokeBot", username: "smoke_bot" };
    // 机器人自己（555）和站长是管理员，9001 是群管理员，9002 是普通成员：抽奖的手动开奖要分得清这三类人
    else if (method === "getChat") {
      // 机器人不在群里时 Telegram 就是这么回错的：抽奖建场前的事前确认靠它
      const t = inChats.get(String(body.chat_id));
      if (t === undefined) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error_code: 400, description: "chat not found" }));
        return;
      }
      result = { id: Number(body.chat_id) ?? 0, type: "supergroup", title: t };
    } else if (method === "getChatMember") result = { status: [555, BOSS, 9001].includes(Number(body.user_id)) ? "administrator" : "member", user: { id: Number(body.user_id) ?? 0 } };
    else if (method === "createChatInviteLink") result = { invite_link: `https://t.me/+INV${crypto.randomBytes(3).toString("hex")}`, member_limit: 1 };
    else if (method === "revokeChatInviteLink") result = { invite_link: body.invite_link ?? "", is_revoked: true };
    else if (method === "getWebhookInfo") result = { url: `${BASE}/hook/tg`, pending_update_count: 0, allowed_updates: ["message", "callback_query", "chat_member", "my_chat_member"] };
    else if (method === "answerCallbackQuery" || method === "deleteMessage" || method === "leaveChat") result = true;
    else result = { message_id: ++midSeq };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, result }));
  });
});

// ---------------------------------------------------------------- D1

/** wrangler --json 对多条语句会连着输出多个 JSON 文档，这里按大括号深度切开。 */
function docs(t) {
  const out = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (start < 0) {
      if (c === "{") {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      out.push(t.slice(start, i + 1));
      start = -1;
    }
  }
  return out.map((s) => JSON.parse(s));
}

function d1Once(sql, asFile) {
  const args = [WR, "d1", "execute", DB, "--local", "--json"];
  if (asFile) {
    const f = path.join(ROOT, ".smoke.sql");
    fs.writeFileSync(f, sql, "utf8");
    args.push("--file", f);
  } else {
    args.push("--command", sql);
  }
  let out;
  try {
    out = execFileSync("node", args, { encoding: "utf8", cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 26 });
  } catch (e) {
    throw new Error(`D1 执行失败：${String(e.stdout || e.message).slice(0, 400)}`);
  }
  const rows = [];
  for (const d of docs(out)) {
    if (d.error) throw new Error(`D1 报错：${d.error.text ?? JSON.stringify(d.error).slice(0, 200)}`);
    if (Array.isArray(d.results)) rows.push(...d.results);
    const r = d.result;
    if (Array.isArray(r)) for (const x of r) if (Array.isArray(x.results)) rows.push(...x.results);
    else if (r && Array.isArray(r.results)) rows.push(...r.results);
  }
  return rows;
}
/** 本地 D1 和 Worker 是同一个 sqlite 文件：赶在它写库的当口读会回 internal error（锁），退一下重来。
 *  EINVAL / 内存分配失败也是同一类撞车（另一个会话在跑 wrangler 时会遇到），一并退避重试。 */
function d1(sql, asFile) {
  for (let k = 0; ; k++) {
    try {
      return d1Once(sql, asFile);
    } catch (e) {
      if (k >= 3 || !/internal error|database is locked|SQLITE_|EINVAL|memory allocation|ECONNRESET/i.test(String(e && e.message))) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600 * (k + 1));
    }
  }
}

const one = (sql) => d1(sql)[0] ?? null;

// ---------------------------------------------------------------- 被测 Worker

let dev;
/** 冒烟用的是假 token，跑完要把站长自己填的 .dev.vars 还原回去。 */
const VARS = path.join(ROOT, ".dev.vars");
const VARS_BAK = path.join(ROOT, ".dev.vars.smokebak");
function restoreVars() {
  if (fs.existsSync(VARS_BAK)) {
    fs.copyFileSync(VARS_BAK, VARS);
    fs.rmSync(VARS_BAK, { force: true });
  }
}
function startDev() {
  if (fs.existsSync(VARS)) fs.copyFileSync(VARS, VARS_BAK);
  fs.writeFileSync(
    VARS,
    [
      `TELEGRAM_BOT_TOKEN="${TOKEN}"`,
      `WEBHOOK_SECRET="${WH_SECRET}"`,
      `ADMIN_ID="${BOSS}"`,
      `TG_API_BASE="http://127.0.0.1:${TG_PORT}/bot"`,
      `ORDER_TIMEOUT_SECONDS="900"`,
      `BOT_USERNAME="smoke_bot"`,
      `PUBLIC_URL="${BASE}"`,
    ].join("\n"),
    "utf8",
  );
  dev = spawn("node", [WR, "dev", "--local", "--port", String(APP_PORT), "--ip", "127.0.0.1", "--test-scheduled"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env });
  dev.stdout.on("data", () => {});
  dev.stderr.on("data", () => {});
}

async function waitForWorker(ms = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

async function post(pathname, form, headers = {}) {
  const body = typeof form === "string" ? form : new URLSearchParams(form).toString();
  const r = await fetch(BASE + pathname, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body,
  });
  return { status: r.status, text: (await r.text()).trim(), loc: r.headers.get("location") ?? "" };
}
async function postJson(pathname, obj, headers = {}) {
  const r = await fetch(BASE + pathname, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(obj) });
  return { status: r.status, text: (await r.text()).trim() };
}
/** 网页端用的 GET：不自动跟随重定向，方便看 302 的 Location。 */
async function get(pathname) {
  const r = await fetch(BASE + pathname, { redirect: "manual" });
  return { status: r.status, text: (await r.text()).trim(), loc: r.headers.get("location") ?? "" };
}
async function tgUpdate(upd, secret = WH_SECRET) {
  const r = await fetch(`${BASE}/hook/tg`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
    body: JSON.stringify(upd),
  });
  return { status: r.status, text: (await r.text()).trim() };
}

let updSeq = 0;
const press = (chat, data) => tgUpdate({ update_id: ++updSeq, callback_query: { id: `cb${updSeq}`, from: { id: chat }, message: { message_id: 1, chat: { id: chat, type: "private" } }, data } });
const write = (chat, text) => tgUpdate({ update_id: ++updSeq, message: { message_id: 2, chat: { id: chat, type: "private" }, from: { id: chat }, text } });

const dm = (cid) => sent.filter((s) => (s.method === "sendMessage" || s.method === "editMessageText") && Number(s.body.chat_id) === cid).map((s) => String(s.body.text ?? ""));
const last = (cid) => dm(cid).at(-1) ?? "";
const called = (m) => sent.filter((s) => s.method === m).length;
/** 短链在按钮里，不在正文；reply_markup 被 pack() 转成了 JSON 字符串，两种形态都要吃下。 */
const urls = (cid) =>
  sent
    .filter((s) => (s.method === "sendMessage" || s.method === "editMessageText") && Number(s.body.chat_id) === cid)
    .flatMap((s) => {
      let rm = s.body.reply_markup;
      if (typeof rm === "string") {
        try {
          rm = JSON.parse(rm);
        } catch {
          rm = null;
        }
      }
      return (rm?.inline_keyboard ?? []).flat().map((b) => b.url ?? "");
    })
    .join("\n");

// ---------------------------------------------------------------- 造数据

function seed() {
  d1(
    [
      "DELETE FROM goods; DELETE FROM cards; DELETE FROM vouchers; DELETE FROM providers; DELETE FROM orders;",
      "DELETE FROM invites; DELETE FROM txs; DELETE FROM receipts; DELETE FROM slugs; DELETE FROM sessions;",
      "DELETE FROM limits; DELETE FROM cursors; DELETE FROM logs; DELETE FROM lotteries; DELETE FROM entries; DELETE FROM prizes; DELETE FROM chats;",
      `INSERT INTO goods (id,title,price,mode,pay,state,rank,group_id,fixed_card,created_at) VALUES
         (1,'冒烟·卡密池',10,'card_pool','both','live',3,'','',${now}),
         (2,'冒烟·兑换码专享',0,'fixed_card','code','live',2,'','FIXED-CONTENT-42',${now}),
         (3,'冒烟·自动入群',10,'group','pay','live',1,'-100999','',${now});`,
      `INSERT INTO providers (code,label,kind,sub_type,pid,secret,pay_url,query_url,watch_addr,chain,slug_mode,is_on,rank) VALUES
         ('smoke','支付宝','lemon','alipay','10001','${RMB_KEY}','https://gw.example.com/submit.php','https://gw.example.com/api.php','','',0,1,1),
         ('coin','USDT','usdt','','88001','${USDT_KEY}','https://payweb.example.com/','',  '${WALLET}','TRX',0,1,2),
         ('wrapped','微信','lemon','wxpay','10002','${RMB_KEY}','https://gw.example.com/submit.php','','','',2,1,3),
         ('lazy','占位通道','lemon','alipay','10003','YOUR_API_KEY','https://gw.example.com/submit.php','','','',0,1,4);`,
      `INSERT INTO cards (goods_id,secret,created_at) VALUES (1,'CARD-AAA',${now}),(1,'CARD-BBB',${now}),(1,'CARD-CCC',${now}),(1,'CARD-DDD',${now}),(1,'CARD-EEE',${now});`,
      `INSERT INTO vouchers (goods_id,code,state,batch,created_at) VALUES
         (1,'SMOKEG1AAA','new','smoke',${now}),(2,'SMOKEG2BBB','new','smoke',${now}),(1,'SMOKEDOFF','off','smoke',${now});`,
      `INSERT INTO orders (uid,goods_id,amount,provider,state,order_no,created_at,origin) VALUES
         (111,1,10,'smoke','open','SMOKE-1',${now},'pay'),
         (112,1,10,'smoke','open','SMOKE-2',${now},'pay'),
         (113,1,10,'coin','open','SMOKE-3',${now},'pay'),
         (114,1,10,'coin','open','SMOKE-4',${now},'pay'),
         (115,1,10,'coin','open','SMOKE-5',${now},'pay'),
         (116,1,10,'coin','open','SMOKE-6',${now},'pay'),
         (117,3,10,'smoke','open','SMOKE-7',${now},'pay'),
         (118,1,10,'lazy','open','SMOKE-8',${now},'pay');`,
    ].join("\n"),
    true,
  );
}

const st = (no) => one(`SELECT state FROM orders WHERE order_no = '${no}'`)?.state;
const usedCards = () => one("SELECT COUNT(*) AS n FROM cards WHERE order_id IS NOT NULL")?.n ?? -1;

// ---------------------------------------------------------------- 用例

async function tests() {
  console.log("\n【1】人民币回调");
  const rmb = (no, money, key = RMB_KEY, extra = {}) =>
    signed({ pid: "10001", type: "alipay", out_trade_no: no, notify_url: `${BASE}/hook/smoke`, return_url: `${BASE}/paid/${no}`, name: "冒烟", money, sign_type: "MD5", trade_no: `TRADE-${no}`, ...extra }, key, "lemon");

  let r = await post("/hook/smoke", rmb("SMOKE-1", "10.00"));
  check("正确签名放行", r.status === 200 && r.text === "success", JSON.stringify(r));
  check("卡密商品直接完成", st("SMOKE-1") === "done", st("SMOKE-1"));
  check("占用 1 张卡密", usedCards() === 1, usedCards());
  check("网关单号留痕", (one("SELECT COUNT(*) AS n FROM receipts WHERE trade_no = 'TRADE-SMOKE-1'")?.n ?? 0) === 1);

  r = await post("/hook/smoke", rmb("SMOKE-1", "10.00"));
  check("重复回调仍回执 success", r.status === 200 && r.text === "success", JSON.stringify(r));
  check("重复回调不双发", usedCards() === 1, usedCards());

  r = await post("/hook/smoke", rmb("SMOKE-2", "10.00", "wrong-key"));
  check("错误密钥被拒", r.status === 403 && r.text === "fail", JSON.stringify(r));
  check("被拒订单仍在待支付", st("SMOKE-2") === "open", st("SMOKE-2"));

  r = await post("/hook/smoke", rmb("SMOKE-2", "9.00"));
  check("金额不符被拒", r.status === 400 && r.text === "fail", JSON.stringify(r));

  r = await post("/hook/lazy", rmb("SMOKE-8", "10.00", "YOUR_API_KEY"));
  check("占位密钥通道不放行", r.status === 403, JSON.stringify(r));
  check("占位通道订单未被改动", st("SMOKE-8") === "open", st("SMOKE-8"));

  r = await post("/hook/nonexist", rmb("SMOKE-2", "10.00"));
  check("未注册的回调地址 404", r.status === 404, JSON.stringify(r));

  console.log("\n【2】USDT 回调");
  const usdt = (o) => signed({ merchantId: "88001", amount: "10", chainType: "TRX", to: WALLET, notifyUrl: `${BASE}/hook/coin`, returnUrl: `${BASE}/paid`, remark: "冒烟", transactionId: o.txid, orderNo: o.orderNo }, USDT_KEY, "usdt");

  r = await postJson("/hook/coin", usdt({ txid: "0xTX-A", orderNo: "SMOKE-3" }));
  check("USDT 正确签名放行", r.status === 200 && r.text === "success", JSON.stringify(r));
  check("USDT 订单完成", st("SMOKE-3") === "done", st("SMOKE-3"));
  check("链上流水落库", (one("SELECT COUNT(*) AS n FROM txs WHERE txid = '0xTX-A'")?.n ?? 0) === 1);

  r = await postJson("/hook/coin", usdt({ txid: "0xTX-A", orderNo: "SMOKE-4" }));
  check("同一笔交易重放不二次入账", r.status === 200 && st("SMOKE-4") === "open", `${JSON.stringify(r)} ${st("SMOKE-4")}`);

  r = await postJson("/hook/coin", usdt({ txid: "0xTX-X", orderNo: "SMOKE-2" }));
  check("订单绑定通道不符被拒", r.status === 400, JSON.stringify(r));
  check("跨通道回调未改动订单", st("SMOKE-2") === "open", st("SMOKE-2"));

  const wrongAddr = usdt({ txid: "0xTX-Y", orderNo: "SMOKE-4" });
  wrongAddr.to = "TSomeoneEls";
  wrongAddr.sign = md5(
    Object.entries(wrongAddr)
      .filter(([k, v]) => k !== "sign" && String(v) !== "")
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([k, v]) => `${k}=${String(v).trim()}`)
      .join("&") +
      `&key=${USDT_KEY}`,
    true,
  );
  r = await postJson("/hook/coin", wrongAddr);
  check("收款地址不符被拒", r.status === 403, JSON.stringify(r));

  r = await postJson("/hook/coin", signed({ merchantId: "88001", amount: "10", chainType: "TRX", to: WALLET, notifyUrl: `${BASE}/hook/coin`, transactionId: "0xTX-B" }, USDT_KEY, "usdt"));
  check("同价多单不猜测入账", r.status === 400, JSON.stringify(r));
  d1("UPDATE orders SET state = 'dead' WHERE order_no IN ('SMOKE-4','SMOKE-5');", true);
  r = await postJson("/hook/coin", signed({ merchantId: "88001", amount: "10", chainType: "TRX", to: WALLET, notifyUrl: `${BASE}/hook/coin`, transactionId: "0xTX-C" }, USDT_KEY, "usdt"));
  check("唯一匹配时按金额入账", r.status === 200 && st("SMOKE-6") === "done", `${JSON.stringify(r)} ${st("SMOKE-6")}`);

  console.log("\n【3】兑换码");
  await press(201, "f.code.1");
  await write(201, " smoke-g2-bbb ");
  check("跨商品兑换被拒", (one("SELECT state FROM vouchers WHERE code = 'SMOKEG2BBB'")?.state ?? "") === "new");
  check("跨商品兑换不产生订单", (one("SELECT COUNT(*) AS n FROM orders WHERE uid = 201")?.n ?? 1) === 0);
  check("被拒时说的是真实原因", /其它商品/.test(last(201)), last(201).slice(0, 80));
  const rf = one("SELECT body FROM logs WHERE kind = 'tg.redeem_fail' ORDER BY id DESC LIMIT 1");
  check("试兑未通过按人留痕", /^201 .*其它商品/.test(rf?.body ?? ""), rf?.body ?? "");
  check("试兑留痕里查不到码本身", (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'tg.redeem_fail' AND body LIKE '%SMOKE%'")?.n ?? 1) === 0);

  await press(202, "f.code.1");
  await write(202, "SMOKE G1 AAA");
  const vo = one("SELECT id,state,order_id,uid FROM vouchers WHERE code = 'SMOKEG1AAA'");
  check("带空格大小写混填也能兑", vo?.state === "used" && vo.uid === 202 && vo.order_id > 0, JSON.stringify(vo));
  check("兑换单已完成", (one(`SELECT state FROM orders WHERE id = ${vo?.order_id ?? 0}`)?.state ?? "") === "done");
  check("兑换占用的卡密来自卡池", usedCards() === 4, usedCards()); // 3 笔支付单 + 1 笔兑换单
  check("核销与成交只落日志不打扰站长", dm(BOSS).every((t) => !t.includes("[兑换成功]") && !t.includes("[成交·卡密]")) && (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'voucher.spent'")?.n ?? 0) >= 1,
    one("SELECT body FROM logs WHERE kind = 'voucher.spent' ORDER BY id DESC LIMIT 1")?.body ?? "");

  await press(203, "f.code.1");
  await write(203, "smokeg1aaa");
  check("同一枚码不能用两次", (one("SELECT COUNT(*) AS n FROM orders WHERE uid = 203")?.n ?? 1) === 0);
  check("复用被拒时提示已使用", /已经被使用/.test(last(203)), last(203).slice(0, 80));

  await press(204, "f.code.1");
  await write(204, "SMOKEDOFF");
  check("已作废的码被拒", (one("SELECT COUNT(*) AS n FROM orders WHERE uid = 204")?.n ?? 1) === 0);

  await press(205, "f.code.2");
  await write(205, "smoke-g2-bbb");
  check("固定卡密商品可用码兑换", (one("SELECT state FROM vouchers WHERE code = 'SMOKEG2BBB'")?.state ?? "") === "used");
  check("固定卡密内容已发出", /FIXED-CONTENT-42/.test(dm(205).join("\n")), dm(205).join("|").slice(0, 120));

  // 卡池排空后再兑：码不该被烧掉
  d1(`INSERT INTO vouchers (goods_id,code,state,batch,created_at) VALUES (1,'SMOKEG1EEE','new','smoke',${now}); UPDATE cards SET order_id = 999999 WHERE goods_id = 1;`, true);
  await press(211, "f.code.1");
  await write(211, "SMOKE G1 EEE");
  check("卡池排空时兑换被拒", (one("SELECT state FROM vouchers WHERE code = 'SMOKEG1EEE'")?.state ?? "") === "new");
  check("被拒时提示的是没货", /没货/.test(last(211)), last(211).slice(0, 90));

  console.log("\n【4】拉群与入群事件");
  r = await post("/hook/smoke", rmb("SMOKE-7", "10.00"));
  check("拉群订单回调放行", r.status === 200 && r.text === "success", JSON.stringify(r));
  check("入群前订单停在已收款", st("SMOKE-7") === "paid", st("SMOKE-7"));
  const inv = one("SELECT id,link,dead FROM invites WHERE order_id = (SELECT id FROM orders WHERE order_no = 'SMOKE-7')");
  check("邀请链接已落库", !!inv?.link && inv.dead === 0, JSON.stringify(inv));
  check("确实调用过建链接", called("createChatInviteLink") >= 1, called("createChatInviteLink"));

  await tgUpdate({ update_id: ++updSeq, chat_member: { chat: { id: -100999 }, new_chat_member: { status: "member", user: { id: 117 } }, invite_link: { invite_link: inv?.link ?? "" } } });
  check("入群后订单完成", st("SMOKE-7") === "done", st("SMOKE-7"));
  check("入群后链接被标记作废", (one(`SELECT dead FROM invites WHERE id = ${inv?.id ?? 0}`)?.dead ?? 0) === 1);
  check("确实调用过撤销链接", called("revokeChatInviteLink") >= 1, called("revokeChatInviteLink"));
  await tgUpdate({ update_id: ++updSeq, chat_member: { chat: { id: -100999 }, new_chat_member: { status: "member", user: { id: 117 } }, invite_link: { invite_link: inv?.link ?? "" } } });
  check("重复入群事件不会重复发货", (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'member.done'")?.n ?? 0) === 1);

  console.log("\n【5】短链与二维码");
  await press(206, "f.pick.1");
  await press(206, "f.buy.1.wrapped");
  const m = (last(206) + "\n" + urls(206)).match(/\/go\/([A-Za-z0-9]+)/);
  check("下单返回短链", !!m, `${last(206).slice(0, 120)} || ${urls(206).slice(0, 120)}`);
  if (m) {
    const g = await fetch(`${BASE}/go/${m[1]}`);
    const gh = await g.text();
    check("短链打开二维码页", g.status === 200 && gh.includes("扫码付款"), gh.slice(0, 120));
    const q = await fetch(`${BASE}/qr.png?s=${m[1]}`);
    const qb = new Uint8Array(await q.arrayBuffer());
    check("二维码是 PNG", q.status === 200 && qb[1] === 0x50 && qb[2] === 0x4e && qb[3] === 0x47 && qb.length > 200, `${q.status} ${qb.length}`);
    const bad = await fetch(`${BASE}/qr.png?s=NOTAKEY`);
    check("陌生 key 不生成二维码", bad.status === 404, bad.status);
  }

  console.log("\n【6】前台与后台边界");
  const shop = await fetch(`${BASE}/shop`);
  check("web 货架可访问", shop.status === 200 && (await shop.text()).includes("冒烟"), shop.status);
  const paid = await fetch(`${BASE}/paid/SMOKE-1`);
  check("付款结果页可访问", paid.status === 200 && (await paid.text()).includes("已完成"), paid.status);
  await write(207, "/start");
  check("/start 有首页", /冒烟|首页|选购|本店/.test(last(207)), last(207).slice(0, 120));
  await press(208, "m.goods");
  check("非站长进不了后台", /没有你能用/.test(last(208)), last(208).slice(0, 80));
  const pb = one("SELECT body FROM logs WHERE kind = 'tg.probe' ORDER BY id DESC LIMIT 1");
  check("陌生人碰后台被点名", /^208 @无用户名 .*碰后台 m\.goods$/.test(pb?.body ?? ""), pb?.body ?? "");
  await press(BOSS, "m.goods");
  check("站长能看到商品列表", /商品管理/.test(last(BOSS)), last(BOSS).slice(0, 80));
  await press(BOSS, "m.stock");
  check("卡密/兑换码入口能落地", /商品管理/.test(last(BOSS)) && !/已经不存在/.test(last(BOSS)), last(BOSS).slice(0, 80));
  await press(BOSS, "m.tools");
  check("自检页能算完", /自检/.test(last(BOSS)), last(BOSS).slice(0, 100));
  d1(`INSERT INTO cards (goods_id,secret,created_at) VALUES (1,'CARD-EXPORT',${now})`);
  await press(BOSS, "m.cards.ex.1");
  check("卡密导出能发文件", last(BOSS).includes("已导出 1 枚") && called("sendDocument") >= 1, `${last(BOSS).slice(0, 100)}｜sendDocument=${called("sendDocument")}`);
  const sec = await tgUpdate({ update_id: ++updSeq, message: { message_id: 3, chat: { id: 209, type: "private" }, from: { id: 209 }, text: "/start" } }, "wrong-secret");
  check("webhook 头不对被拒", sec.status === 403, JSON.stringify(sec));
  const grp = await tgUpdate({ update_id: ++updSeq, message: { message_id: 4, chat: { id: -5550, type: "group" }, from: { id: 210 }, text: "在吗" } });
  check("群里闲聊不回复", grp.status === 200 && !dm(-5550).length, dm(-5550).join("|").slice(0, 60));

  d1(`INSERT INTO orders (uid,goods_id,amount,provider,state,order_no,created_at,origin) VALUES (303,2,0,'smoke','open','SMOKE-DMFAIL',${now},'pay')`);
  await post("/hook/smoke", rmb("SMOKE-DMFAIL", "0.00"));
  check("私信失败时已付款订单不误标完成", st("SMOKE-DMFAIL") === "paid", st("SMOKE-DMFAIL"));
  noDm303 = false;
  await write(303, "/start");
  check("用户 /start 能复用原订单补发", st("SMOKE-DMFAIL") === "done" && dm(303).join("|").includes("FIXED-CONTENT-42"), `${st("SMOKE-DMFAIL")}｜${dm(303).join("|").slice(-120)}`);
  noDm303 = true;

  d1(`INSERT INTO vouchers (goods_id,code,state,batch,created_at) VALUES (2,'SMOKE-PENDING','new','smoke',${now})`);
  noDm306 = true;
  await press(306, "f.code.2");
  await write(306, "SMOKE-PENDING");
  const vpNo = one("SELECT order_no FROM orders WHERE uid = 306 AND origin = 'code' ORDER BY id DESC LIMIT 1")?.order_no ?? "";
  check("兑换成功但私信失败时明确提示待补发", /暂时没完成|\/start/.test(last(306)) && !!vpNo && st(vpNo) === "paid", last(306).slice(-160));
  noDm306 = false;
  await write(306, "/start");
  check("待补发兑换单可由 /start 完成", st(vpNo) === "done" && dm(306).join("|").includes("FIXED-CONTENT-42"), `${st(vpNo)}｜${dm(306).join("|").slice(-120)}`);

  console.log("\n【7】定时兜底");
  check("按钮与文本处理全程无异常留痕", (one("SELECT COUNT(*) AS n FROM logs WHERE kind IN ('tg.callback','http.error')")?.n ?? 1) === 0,
    one("SELECT kind, body FROM logs WHERE kind IN ('tg.callback','http.error') ORDER BY id DESC LIMIT 1")?.body ?? "");
  d1(`UPDATE slugs SET created_at = ${now - 999999}; INSERT INTO limits (bucket,hits,expires_at) VALUES ('x.1.1',1,${now - 10});`, true);
  const sched = await fetch(`${BASE}/__scheduled`);
  check("__scheduled 可手动触发", sched.status === 200, sched.status);
  check("过期短链被清理", (one(`SELECT COUNT(*) AS n FROM slugs WHERE created_at < ${now - 604800}`)?.n ?? 1) === 0);
  check("过期限流桶被清理", (one(`SELECT COUNT(*) AS n FROM limits WHERE expires_at < ${now}`)?.n ?? 1) === 0, one(`SELECT bucket, expires_at FROM limits WHERE expires_at < ${now}`)?.bucket ?? "");

  console.log("\n【8】网页下单");
  // 网页链路：货架 → 选通道 → 须知 → 建单 → 回调 → 领取页，全程不碰 Telegram
  // 前 7 组把 5 张卡抽得差不多了，这里自备两张，避免「缺货」判定把用例带偏
  d1(`INSERT INTO cards (goods_id,secret,created_at) VALUES (1,'CARD-WEB-A',${now}),(1,'CARD-WEB-B',${now})`);
  let rr;
  rr = await get("/shop");
  check("货架给出购买入口", rr.status === 200 && rr.text.includes("/buy/1"), rr.status);
  const head = await fetch(`${BASE}/shop`, { method: "HEAD" });
  check("HEAD 请求也走同一条路由", head.status === 200 && (await head.text()).trim() === "", head.status);
  check("兑换码专享商品在货架给兑换入口", rr.text.includes("使用兑换码") && rr.text.includes("/buy/2"));

  rr = await get("/buy/3");
  check("结算页列出可用通道", rr.status === 200 && rr.text.includes('value="smoke"') && rr.text.includes('value="coin"'), rr.status);
  check("占位密钥通道不出现在网页", !rr.text.includes('value="lazy"'));

  rr = await get("/buy/2");
  check("仅兑换码商品在网页给兑换入口", rr.text.includes("有兑换码") && rr.text.includes('action="/redeem/2"'), rr.text.slice(0, 90));

  const openBefore = one("SELECT COUNT(*) AS n FROM orders WHERE state = 'open' AND uid <> 0")?.n ?? -1;
  let steps = await post("/buy/1", { code: "smoke" });
  if (steps.text.includes("/buy/1/pay")) steps = await post("/buy/1/pay", { code: "smoke", agree: "1" });
  const t1 = (steps.text.match(/\/r\/([A-Za-z0-9]{16})/) || [])[1] ?? "";
  check("网页下单先过须知再出订单", steps.status === 200 && !!t1, steps.text.slice(0, 100));
  const wOrder = one(`SELECT uid, provider, origin, ticket FROM orders WHERE ticket = '${t1}'`);
  check("网页订单归属为匿名买家", wOrder?.uid === 0 && wOrder?.origin === "web" && wOrder?.provider === "smoke", JSON.stringify(wOrder));
  check("网页下单不会关别人的待付单", (one("SELECT COUNT(*) AS n FROM orders WHERE state = 'open' AND uid <> 0")?.n ?? -1) === openBefore);

  rr = await get(`/r/${t1}`);
  check("付款前领取页不发货", rr.status === 200 && rr.text.includes("等待付款") && !rr.text.includes("CARD-"), rr.text.slice(0, 120));
  rr = await get("/r/ZZZZZZZZZZZZZZZZ");
  check("猜不出的领取链接返回 404", rr.status === 404 && !rr.text.includes("CARD-"), rr.status);
  rr = await get(`/r/${t1}?ck=1`);
  check("未到账时核对给出解释", rr.text.includes("还没有查到这笔款项到账") || rr.text.includes("超过支付时限"), rr.text.slice(0, 120));

  const wNo = one(`SELECT order_no FROM orders WHERE ticket = '${t1}'`)?.order_no ?? "";
  rr = await post("/hook/smoke", rmb(wNo, "10.00"));
  check("网页订单回调照常入账", rr.status === 200 && rr.text === "success", JSON.stringify(rr));
  const csecret = one(`SELECT c.secret FROM cards c JOIN orders o ON o.id = c.order_id WHERE o.ticket = '${t1}'`)?.secret ?? "";
  check("网页订单占用一张卡密", !!csecret, csecret);
  check("网页订单不会往 TG 空会话发私信", !sent.some((s) => (s.method === "sendMessage" || s.method === "editMessageText") && Number(s.body.chat_id) === 0));
  rr = await get(`/r/${t1}`);
  check("领取页显示卡密", rr.text.includes("订单已完成") && rr.text.includes(csecret), rr.text.slice(0, 140));
  rr = await get(`/paid/${wNo}`);
  check("只有订单号拿不到卡密", !rr.text.includes(csecret) && rr.text.includes("领取页"), rr.text.slice(0, 140));

  steps = await post("/buy/1", { code: "wrapped" });
  if (steps.text.includes("/buy/1/pay")) steps = await post("/buy/1/pay", { code: "wrapped", agree: "1" });
  const t3 = (steps.text.match(/\/r\/([A-Za-z0-9]{16})/) || [])[1] ?? "";
  check("二维码包装在网页也出图", steps.text.includes("/qr.png?s=") && !!t3, steps.text.slice(0, 120));
  const wtarget = decodeURIComponent(one(`SELECT target FROM slugs WHERE order_no = (SELECT order_no FROM orders WHERE ticket = '${t3}')`)?.target ?? "");
  check("网关回跳指向领取页而不是结果页", wtarget.includes(`/r/${t3}`), wtarget.slice(-90));

  steps = await post("/buy/3", { code: "smoke" });
  if (steps.text.includes("/buy/3/pay")) steps = await post("/buy/3/pay", { code: "smoke", agree: "1" });
  const t2 = (steps.text.match(/\/r\/([A-Za-z0-9]{16})/) || [])[1] ?? "";
  const gNo = one(`SELECT order_no FROM orders WHERE ticket = '${t2}'`)?.order_no ?? "";
  await post("/hook/smoke", rmb(gNo, "10.00"));
  const winv = one(`SELECT id, link FROM invites WHERE order_id = (SELECT id FROM orders WHERE ticket = '${t2}')`)?.link ?? "";
  rr = await get(`/r/${t2}`);
  check("网页拉群订单给出入群链接", !!winv && rr.text.includes(winv), rr.text.slice(0, 120));
  await tgUpdate({ update_id: ++updSeq, chat_member: { chat: { id: -100999 }, new_chat_member: { status: "member", user: { id: 777 } }, invite_link: { invite_link: winv } } });
  check("靠链接认领让网页订单完成", st(gNo) === "done", st(gNo));
  check("入群后链接同步作废", (one(`SELECT i.dead FROM invites i JOIN orders o ON o.id = i.order_id WHERE o.ticket = '${t2}'`)?.dead ?? 0) === 1, one(`SELECT i.dead FROM invites i JOIN orders o ON o.id = i.order_id WHERE o.ticket = '${t2}'`)?.dead);
  rr = await get(`/r/${t2}`);
  check("入群后领取页显示已完成", rr.text.includes("已确认你加入群组"), rr.text.slice(0, 120));

  d1(`INSERT INTO goods (id,title,price,mode,pay,state,created_at) VALUES (9,'冒烟·空货',5,'card_pool','pay','live',${now})`);
  rr = await get("/buy/9");
  check("卡池见底时网页拒绝下单", rr.text.includes("暂时缺货"), rr.text.slice(0, 90));
  rr = await post("/buy/9/pay", { code: "smoke", agree: "1" });
  check("绕过页面直接提交也拦得住", rr.status === 200 && rr.text.includes("失效"), rr.text.slice(0, 90));
  d1(`INSERT INTO vouchers (goods_id,code,state,batch,created_at) VALUES
       (2,'WEBG2AAAA','new','smoke',${now}),(2,'WEBG2BBBB','new','smoke',${now}),
       (2,'WEBG2OFF','off','smoke',${now}),(1,'WEBCROSS','new','smoke',${now});
     INSERT INTO cards (goods_id,secret,created_at) VALUES (1,'CARD-WEB-C',${now})`);

  rr = await post("/redeem/3", { voucher: "WEBG2AAAA" });
  check("付款专享商品不接受兑换码", rr.status === 200 && rr.text.includes("不接受兑换码"), rr.text.slice(0, 90));
  rr = await post("/redeem/2", { voucher: "web g2-aaaa" });
  const vT = (new URL(rr.loc).pathname.match(/\/r\/([A-Za-z0-9]{16})/) || [])[1] ?? "";
  check("网页核销后跳到领取页", rr.status === 303 && rr.loc.endsWith(`/r/${vT}`) && !!vT, `${rr.status} ${rr.loc}`);
  check("核销写的网页订单 uid 为 0", one(`SELECT uid, origin FROM orders WHERE ticket = '${vT}'`)?.uid === 0);
  rr = await get(`/r/${vT}`);
  check("兑换的固定卡密在领取页可见", rr.text.includes("FIXED-CONTENT-42") && !rr.text.includes("已收到付款"), rr.text.slice(0, 140));
  rr = await post("/redeem/2", { voucher: "WEBG2AAAA" });
  check("同一枚码网页上也只能兑一次", rr.text.includes("已经被使用"), rr.text.slice(0, 90));

  rr = await post("/redeem/2", { voucher: "WEBCROSS" });
  check("跨商品兑换在网页被拒", rr.text.includes("兑换码无效") && !rr.text.includes("其它商品"), rr.text.slice(0, 90));
  check("跨商品兑换不烧码", (one("SELECT state FROM vouchers WHERE code = 'WEBCROSS'")?.state ?? "") === "new");
  rr = await post("/redeem/2", { voucher: "WEBG2OFF" });
  check("已作废的码在网页被拒", rr.text.includes("已作废"), rr.text.slice(0, 90));
  const payPage = await get("/buy/1");
  check("both 商品的支付页也给兑换框", payPage.text.includes('action="/redeem/1"') && (await get("/buy/2")).text.includes('action="/redeem/2"'));
  const rlWho = "203.0.113.55";
  const rlBucket = `spend.w.${rlWho}.${Math.floor(Date.now() / 60000)}`;
  d1(`INSERT INTO limits (bucket,hits,expires_at) VALUES ('${rlBucket}',8,${Math.floor(Date.now() / 1000) + 120}) ON CONFLICT(bucket) DO UPDATE SET hits = 8`);
  const burst = await post("/redeem/2", { voucher: "NOPE-RATE-TEST" }, { "cf-connecting-ip": rlWho });
  check("网页核销按来源 IP 限流", burst.text.includes("操作太频繁"), burst.text.slice(0, 90));
  const lim = one("SELECT body FROM logs WHERE kind = 'limit' AND body LIKE 'spend w.203.0.113.55 %' ORDER BY id DESC LIMIT 1");
  check("限流撞墙记下来源与次数", /^spend \S+ 9\/8$/.test(lim?.body ?? ""), lim?.body ?? "");
  check("同一个窗口只记一次撞墙", (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'limit' AND body LIKE 'spend %'")?.n ?? 0) === 1);
  check("兑换失败留痕但不写码本身", (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'web.redeem_fail'")?.n ?? 0) >= 3 &&
    (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'web.redeem_fail' AND body LIKE '%WEB%'")?.n ?? 1) === 0);
  check("兑换链路全程无异常留痕", (one("SELECT COUNT(*) AS n FROM logs WHERE kind = 'http.error'")?.n ?? 1) === 0,
    one("SELECT body FROM logs WHERE kind = 'http.error' ORDER BY id DESC LIMIT 1")?.body ?? "");

  console.log("\n【9】群抽奖");
  // 三件事各验一遍：群里开得起来、发得出私信就当场发货、发不出的挂着他来领；顺带盯住额度（不刷屏、就地开奖、cron 接力）。
  const G1 = -100777, G2 = -100888, G3 = -100555, G4 = -100666, G5 = -100444, G6 = -100333;
  d1(
    `INSERT INTO cards (goods_id,secret,created_at) VALUES
       (1,'LOT-1',${now}),(1,'LOT-2',${now}),(1,'LOT-3',${now}),(1,'LOT-4',${now}),(1,'LOT-5',${now}),(1,'LOT-6',${now}),
       (1,'LOT-7',${now}),(1,'LOT-8',${now}),(1,'LOT-9',${now}),(1,'LOT-10',${now}),(1,'LOT-11',${now}),(1,'LOT-12',${now});`,
    true,
  );
  const gmsg = (gid, uid, text) => tgUpdate({ update_id: ++updSeq, message: { message_id: 5, chat: { id: gid, type: "group" }, from: { id: uid, username: `u${uid}` }, text } });
  /** 机器人自己被拉进群 / 退群：名单和「getChat 查得到」要一起变，不然测不出事前确认。 */
  const moved = (gid, status, title = "") => {
    if (status === "left" || status === "kicked") inChats.delete(String(gid));
    else inChats.set(String(gid), title);
    return tgUpdate({ update_id: ++updSeq, my_chat_member: { chat: { id: gid, type: "supergroup", title }, new_chat_member: { status, user: { id: 555, is_bot: true } } } });
  };
  const gpress = (gid, uid, data) => tgUpdate({ update_id: ++updSeq, callback_query: { id: `cb${updSeq}`, from: { id: uid, username: `u${uid}` }, message: { message_id: 900, chat: { id: gid, type: "group" } }, data } });
  const toast = () => String(sent.filter((s) => s.method === "answerCallbackQuery").at(-1)?.body?.text ?? "");
  const cnt = (sql) => one(sql)?.n ?? -1;
  const lot = (id) => one(`SELECT id,state,msg_id,prize,drawn_at FROM lotteries WHERE id = ${id}`);
  const prize = (id) => one(`SELECT state,order_id FROM prizes WHERE lottery_id = ${id}`);
  const btns = (cid) => {
    const s = sent.filter((x) => (x.method === "sendMessage" || x.method === "editMessageText") && Number(x.body.chat_id) === cid).at(-1);
    let rm = s?.body?.reply_markup;
    if (typeof rm === "string") {
      try {
        rm = JSON.parse(rm);
      } catch {
        rm = null;
      }
    }
    return (rm?.inline_keyboard ?? []).flat();
  };
  const keys = (cid) => btns(cid).map((b) => b.callback_data ?? b.url ?? "");
  /** 按按钮上的字找到它的 callback_data：验的就是「看得见字、点得动」这回事。 */
  const byLabel = (cid, want) => btns(cid).find((b) => (b.text ?? "").includes(want))?.callback_data ?? "";
  const mkLot = (gid, goods, n, o = {}) => {
    d1(`INSERT INTO lotteries (group_id,goods_id,prize,keyword,cap,draw_at,note,state,msg_id,created_by,created_at) VALUES ('${gid}',${goods},${n},'${o.kw ?? ""}',${o.cap ?? 0},${o.at ?? 0},'','live',${o.mid ?? 0},${BOSS},${now})`);
    return one("SELECT id FROM lotteries ORDER BY id DESC LIMIT 1")?.id ?? 0;
  };
  const joinAs = (lid, uid) => d1(`INSERT INTO entries (lottery_id,uid,handle,joined_at) VALUES (${lid},${uid},'u${uid}',${now})`);
  const grpSays = (gid, m) => sent.filter((s) => s.method === m && Number(s.body.chat_id) === gid).length;
  const askMember = called("getChatMember");
  const shipLogs = cnt("SELECT COUNT(*) AS n FROM logs WHERE kind = 'ship.card'");
  const bossShips = () => dm(BOSS).filter((t) => t.includes("[成交·卡密]")).length;
  const bossShips0 = bossShips();

  await press(BOSS, "m.lot");
  check("控制台进得来抽奖页", /🎲 群抽奖/.test(last(BOSS)) && keys(BOSS).includes("m.lot.new"), last(BOSS).slice(0, 80));
  // 前面几节在 -5550 那个群里发过消息，机器人已经认识它了；这里先清空名单，好把「一个群都不认识」那条分支测到
  d1("DELETE FROM chats;");
  await press(BOSS, "m.lot.new");
  check("一个群都不认识时给两条路", /我手上还没有可用的群/.test(last(BOSS)) && keys(BOSS).includes("m.lot.manual") && !keys(BOSS).some((k) => k.startsWith("m.lot.pick.")), last(BOSS).slice(0, 110));
  await moved(G1, "administrator", "冒烟·客户一群");
  check("被拉进群就自动记下群名", (one(`SELECT title FROM chats WHERE chat_id = '${G1}'`)?.title ?? "") === "冒烟·客户一群", JSON.stringify(one(`SELECT chat_id,kind,alive,title FROM chats WHERE chat_id = '${G1}'`)));
  await moved(G2, "member", "冒烟·客户二群");
  await moved(G2, "left");
  check("退群后从点选名单里划掉", (one(`SELECT alive FROM chats WHERE chat_id = '${G2}'`)?.alive ?? 1) === 0 && cnt("SELECT COUNT(*) AS n FROM chats WHERE alive = 1") === 1, JSON.stringify(d1("SELECT chat_id,alive FROM chats")));
  await press(BOSS, "m.lot.new");
  check("新建时先让站长点群名", /先点群/.test(last(BOSS)) && last(BOSS).includes("冒烟·客户一群") && !last(BOSS).includes("冒烟·客户二群") && keys(BOSS).some((k) => k.startsWith("m.lot.pick.")), `${last(BOSS).slice(0, 90)}｜${keys(BOSS).join(" ")}`);
  const room1 = one(`SELECT id FROM chats WHERE chat_id = '${G1}'`)?.id ?? 0;
  const room2 = one(`SELECT id FROM chats WHERE chat_id = '${G2}'`)?.id ?? 0;
  await press(BOSS, `m.lot.pick.${room2}`);
  check("点一个已经退掉的群会被挡下", /我已经不在/.test(last(BOSS)) && keys(BOSS).includes("m.lot.new"), last(BOSS).slice(0, 120));
  await press(BOSS, "m.lot.manual");
  check("手填照样从第一步问起", /哪个群/.test(last(BOSS)) && /第 1\/7 步/.test(last(BOSS)), last(BOSS).slice(0, 90));
  for (const a of ["-1001234567890", "1", "2", "跳过", "跳过", "抽奖", "跳过"]) await write(BOSS, a);
  check("不在群里时发帖前就拦下", /我不在 -1001234567890 这个群里/.test(last(BOSS)) && cnt("SELECT COUNT(*) AS n FROM lotteries") === 0, last(BOSS).slice(0, 130));
  await press(BOSS, "m.lot.new");
  await press(BOSS, `m.lot.pick.${room1}`);
  check("点群名后从第二步接着问", /第 2\/7 步/.test(last(BOSS)) && /哪件商品/.test(last(BOSS)), last(BOSS).slice(0, 110));
  for (const a of ["1", "2", "3", "跳过", "抽奖", "中奖的发个截图"]) await write(BOSS, a);
  const la = one("SELECT id FROM lotteries ORDER BY id DESC LIMIT 1")?.id ?? 0;
  check("选完群就建好场次", /抽奖帖已经发到群里/.test(last(BOSS)) && last(BOSS).includes("冒烟·客户一群") && lot(la)?.state === "live" && (lot(la)?.msg_id ?? 0) > 0, `${last(BOSS).slice(0, 70)}｜${JSON.stringify(lot(la))}`);
  const ptext = last(G1);
  check("帖子写清奖品与条件", ptext.includes("🎁 抽奖｜冒烟·卡密池 × 2 份") && ptext.includes("满 3 人自动开奖") && ptext.includes("中奖的发个截图"), ptext.slice(0, 150));
  check("帖子带上先私聊的提醒", ptext.includes("先戳 @smoke_bot 发一句 /start"), ptext.slice(-150));
  check("帖子给出参与与开奖按钮", keys(G1).includes(`l.join.${la}`) && keys(G1).includes(`l.draw.${la}`) && keys(G1).some((k) => k.includes("t.me/smoke_bot?start=")), keys(G1).join(" "));
  check("建场只留一条后台痕迹", cnt(`SELECT COUNT(*) AS n FROM logs WHERE kind = 'lot.new' AND body LIKE '%[抽奖开始] ${la}%'`) === 1);
  await press(BOSS, "m.menu");
  check("控制台首页标出进行中", /抽奖 1 场进行中/.test(last(BOSS)), last(BOSS).slice(0, 130));

  await gmsg(G1, BOSS, "/抽奖");
  check("群里发 /抽奖 跳过群 ID 直接问奖品", /第 2\/7 步/.test(last(BOSS)) && !/哪个群/.test(last(BOSS)), last(BOSS).slice(0, 110));
  for (const a of ["1", "1", "跳过", "跳过", "跳过", "跳过"]) await write(BOSS, a);
  check("一个群同时只留一条帖子", /已经有一场在跑/.test(last(BOSS)) && cnt("SELECT COUNT(*) AS n FROM lotteries") === 1, last(BOSS).slice(0, 130));

  // 点按为主、两处故意走「我自己写」打字：证明候选和自定义共用同一条校验
  const G7 = -100222;
  await moved(G7, "administrator", "冒烟·按点建场的群");
  await press(BOSS, "m.lot.new");
  const room7 = one(`SELECT id FROM chats WHERE chat_id = '${G7}'`)?.id ?? 0;
  await press(BOSS, `m.lot.pick.${room7}`);
  const kGood = byLabel(BOSS, "冒烟·卡密池");
  check("选商品给的是按钮不是编号框", kGood?.startsWith("m.wiz.val.") && byLabel(BOSS, "我自己写").startsWith("m.wiz.val.") && /点一个就行/.test(last(BOSS)), `${last(BOSS).slice(0, 70)}｜${keys(BOSS).join(" ")}`);
  await press(BOSS, byLabel(BOSS, "我自己写"));
  check("点「我自己写」这一步改成打字", !keys(BOSS).some((k) => k.startsWith("m.wiz.val.")) && /把内容直接打字发我/.test(last(BOSS)), keys(BOSS).join(" "));
  await write(BOSS, "1");
  check("打字填完商品照样走到第三步", /第 3\/7 步/.test(last(BOSS)) && /抽几份/.test(last(BOSS)) && keys(BOSS).filter((k) => k.startsWith("m.wiz.val.")).length === 6, last(BOSS).slice(0, 90));
  await press(BOSS, byLabel(BOSS, "2 份"));
  await write(BOSS, "3");
  await press(BOSS, byLabel(BOSS, "满人再开"));
  check("按「满人再开」等于不定时开奖", /第 6\/7 步/.test(last(BOSS)) && /已按「不定时开奖」处理/.test(last(BOSS)), last(BOSS).slice(0, 120));
  await press(BOSS, byLabel(BOSS, "我自己写"));
  await write(BOSS, "上车");
  check("关键词也能自己打字定", /第 7\/7 步/.test(last(BOSS)) && byLabel(BOSS, "不加说明").startsWith("m.wiz.val."), last(BOSS).slice(0, 90));
  await press(BOSS, byLabel(BOSS, "不加说明"));
  const lg = one("SELECT id,goods_id,prize,cap,draw_at,keyword,state FROM lotteries ORDER BY id DESC LIMIT 1");
  check("点按加打字能建好一场", /抽奖帖已经发到群里/.test(last(BOSS)) && lg?.prize === 2 && lg?.cap === 3 && lg?.keyword === "上车" && lg?.draw_at === 0 && (lg?.state ?? "") === "live", JSON.stringify(lg));
  check("点出来的帖子照样能参与", keys(G7).includes(`l.join.${lg?.id ?? 0}`) && last(G7).includes("满 3 人自动开奖"), last(G7).slice(0, 120));
  await press(BOSS, "m.wiz.val.0");
  check("向导办完后旧按钮给个说法", /已经办完或者超时/.test(last(BOSS)), last(BOSS).slice(0, 90));

  const ent = () => cnt(`SELECT COUNT(*) AS n FROM entries WHERE lottery_id = ${la}`);
  await gpress(G1, 301, `l.join.${la}`);
  check("按钮参与记上人数", toast().includes("已记上，现在 1 人") && ent() === 1, toast());
  await gpress(G1, 301, `l.join.${la}`);
  check("重复点不涨人数", toast().includes("你已经参与过了") && ent() === 1, toast());
  await gmsg(G1, 302, "抽奖！");
  check("发关键词也算参与", ent() === 2 && cnt(`SELECT COUNT(*) AS n FROM logs WHERE kind = 'lot.join'`) === 1, `${ent()}｜${toast()}`);
  await gmsg(G1, 304, "今晚吃面");
  check("无关群消息不接话不计数", ent() === 2 && grpSays(G1, "sendMessage") === 1, `${ent()}｜${last(G1).slice(0, 40)}`);
  await gmsg(G1, 9002, "抽奖");
  check("跨过阈值那次点击就地开奖", lot(la)?.state === "drawn" && cnt(`SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ${la}`) === 2, JSON.stringify(lot(la)));
  const win = d1(`SELECT uid FROM prizes WHERE lottery_id = ${la}`).map((r) => r.uid);
  check("中奖的人当场拿到货", cnt(`SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ${la} AND state = 'shipped'`) === 2, win.join(","));
  check("开奖公告就地改帖子", last(G1).includes("🎉 开奖｜冒烟·卡密池 × 2 份") && last(G1).includes("一共 3 人参与。"), last(G1).slice(0, 150));
  check("开奖后按钮换成已开奖", keys(G1).includes(`l.done.${la}`) && !keys(G1).some((k) => k.startsWith("l.draw.")), keys(G1).join(" "));
  check("群里总共只发了一条改了一条", grpSays(G1, "sendMessage") === 1 && grpSays(G1, "editMessageText") === 1, `${grpSays(G1, "sendMessage")}/${grpSays(G1, "editMessageText")}`);
  check("中奖私信不说付款已确认", win.every((u) => dm(u).join("|").includes("抽奖中奖") && !dm(u).join("|").includes("付款已确认")), win.map((u) => last(u).slice(0, 60)).join(" ┃ "));
  check("中奖单记成 0 元抽奖单", cnt(`SELECT COUNT(*) AS n FROM orders WHERE origin = 'lotto' AND amount = 0 AND state = 'done'`) === 2 && cnt("SELECT COUNT(*) AS n FROM orders WHERE origin = 'lotto' AND amount <> 0") === 0);
  check("批量成交不逐条播报站长", bossShips() === bossShips0 && cnt("SELECT COUNT(*) AS n FROM logs WHERE kind = 'ship.card'") === shipLogs + 2 && cnt(`SELECT COUNT(*) AS n FROM logs WHERE kind = 'lot.drawn' AND body LIKE '%[抽奖开奖] ${la}%'`) === 1,
    `站长私信 ${bossShips0}→${bossShips()}｜留痕 ${shipLogs}→${cnt("SELECT COUNT(*) AS n FROM logs WHERE kind = 'ship.card'")}`);
  await gpress(G1, 305, `l.join.${la}`);
  check("开完的场再点只提示", toast().includes("这场已经开奖了") && ent() === 3, toast());

  const lb = mkLot(G2, 1, 1);
  await gpress(G2, 9002, `l.join.${lb}`);
  await gpress(G2, 9002, `l.draw.${lb}`);
  check("普通成员点不动开奖", toast().includes("只有群管理员能提前开奖") && lot(lb)?.state === "live", toast());
  await gpress(G2, 9001, `l.draw.${lb}`);
  check("群管理员能就地开奖", toast().includes("开始开奖") && lot(lb)?.state === "drawn" && cnt(`SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ${lb} AND state = 'shipped'`) === 1, `${toast()}｜${JSON.stringify(lot(lb))}`);
  check("查群管理员身份每次点击只问一遍", called("getChatMember") - askMember === 2, String(called("getChatMember") - askMember));

  const lc = mkLot(G3, 2, 1);
  joinAs(lc, 303);
  const cardsPre = usedCards();
  await press(BOSS, `m.lot.draw.${lc}`);
  check("私信发不出时奖品挂起", prize(lc)?.state === "held" && !prize(lc)?.order_id, JSON.stringify(prize(lc)));
  check("挂起不烧库存也不建单", usedCards() === cardsPre && cnt(`SELECT COUNT(*) AS n FROM orders WHERE origin = 'lotto' AND uid = 303`) === 0);
  check("详情页说明待领取", /1 份还没到手/.test(last(BOSS)) && keys(BOSS).includes(`m.lot.poke.${lc}`), last(BOSS).slice(0, 180));
  await press(BOSS, `m.lot.poke.${lc}`);
  check("催领对联系不上的人算 0", /成功提醒 0 人/.test(last(BOSS)), last(BOSS).slice(0, 120));
  noDm303 = false;
  await write(303, "/start");
  check("他私聊后奖自动补上", prize(lc)?.state === "shipped" && dm(303).join("|").includes("FIXED-CONTENT-42"), JSON.stringify(prize(lc)));
  check("补发也只说中奖", dm(303).join("|").includes("抽奖中奖") && !dm(303).join("|").includes("付款已确认"), dm(303).join(" ┃ ").slice(0, 180));

  const ld = mkLot(G4, 1, 6);
  for (const u of [401, 402, 403, 404, 405, 406, 407, 408]) joinAs(ld, u);
  await press(BOSS, `m.lot.draw.${ld}`);
  check("一次点击只搬 4 份", lot(ld)?.state === "drawing" && cnt(`SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ${ld}`) === 4, JSON.stringify(lot(ld)));
  check("没搬完的留给定时任务", cnt(`SELECT COUNT(*) AS n FROM logs WHERE kind = 'lot.batch' AND body LIKE '%还差 2 份%'`) === 1);
  const lf = mkLot(G6, 9, 1, { at: now - 60 });
  joinAs(lf, 410);
  await fetch(`${BASE}/__scheduled`);
  check("定时任务接力把剩下的发完", lot(ld)?.state === "drawn" && cnt(`SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ${ld} AND state = 'shipped'`) === 6, JSON.stringify(lot(ld)));
  check("到点没开的由 cron 开掉", lot(lf)?.state === "drawn", JSON.stringify(lot(lf)));
  check("cron 记下推进了几场", cnt(`SELECT COUNT(*) AS n FROM logs WHERE kind = 'cron.sweep' AND body LIKE '%推进抽奖 2 场%'`) === 1, one("SELECT body FROM logs WHERE kind = 'cron.sweep' ORDER BY id DESC LIMIT 1")?.body ?? "");
  await press(BOSS, "m.lot");
  const listTxt = last(BOSS);
  check("列表页给出人数与待补", listTxt.includes(`#${lf} 冒烟·空货 ×1`) && listTxt.includes("1 人｜中 1（待补 1）"), listTxt.slice(0, 300));
  check("卡池见底时奖挂住不白扣", prize(lf)?.state === "held" && cnt("SELECT COUNT(*) AS n FROM orders WHERE origin = 'lotto' AND goods_id = 9 AND state = 'done'") === 0, JSON.stringify(prize(lf)));
  d1(`INSERT INTO cards (goods_id,secret,created_at) VALUES (9,'LOT-RESTOCK',${now})`);
  await write(410, "/start");
  check("补货后私聊一次就领走", prize(lf)?.state === "shipped" && dm(410).join("|").includes("LOT-RESTOCK"), dm(410).join(" ┃ ").slice(0, 160));
  check("补发复用原来那笔单", cnt("SELECT COUNT(*) AS n FROM orders WHERE origin = 'lotto' AND goods_id = 9") === 1);

  const le = mkLot(G5, 1, 1, { mid: 4321 });
  await press(BOSS, `m.lot.stop.${le}`);
  check("停场把帖子改成已取消", /这场抽奖取消了/.test(last(G5)) && lot(le)?.state === "off", last(G5).slice(0, 100));
  check("抽奖全程无异常留痕", cnt("SELECT COUNT(*) AS n FROM logs WHERE kind IN ('tg.callback','http.error')") === 0,
    one("SELECT kind, body FROM logs WHERE kind IN ('tg.callback','http.error') ORDER BY id DESC LIMIT 1")?.body ?? "");

  console.log("\n【10】后台日志筛选与额度自记账");
  d1(`INSERT INTO logs (kind, body, created_at) VALUES ('ship.card','FILTER_SALE_ONLY',${now}),('http.error','FILTER_ERROR_ONLY',${now}),('admin.force','FILTER_OTHER',${now})`);
  await press(BOSS, "m.logs.sale.1");
  const saleLogs = last(BOSS);
  check("日志可只看成交", saleLogs.includes("只看成交") && saleLogs.includes("FILTER_SALE_ONLY") && !saleLogs.includes("FILTER_ERROR_ONLY") && !saleLogs.includes("FILTER_OTHER"), saleLogs.slice(0, 260));
  await press(BOSS, "m.logs.error.1");
  const errorLogs = last(BOSS);
  check("日志可只看异常", errorLogs.includes("只看异常") && errorLogs.includes("FILTER_ERROR_ONLY") && !errorLogs.includes("FILTER_SALE_ONLY") && !errorLogs.includes("FILTER_OTHER"), errorLogs.slice(0, 260));
  await press(BOSS, "m.logs.2");
  check("旧版日志翻页按钮仍可用", last(BOSS).includes("📜 留痕（全部）"), last(BOSS).slice(0, 180));
  console.log("\n【11】额度自记账");
  // 用当下的 UTC 日序号：整个跑测如果跨了 UTC 午夜，写死的 now 会对不上行
  const day = Math.floor(Date.now() / 86400000);
  await fetch(`${BASE}/__scheduled`); // 定时任务收尾会强制把 isolate 里攒着的账落库
  const us = one(`SELECT * FROM usage_daily WHERE day = ${day}`);
  check("当天攒出一行额度账", !!us, JSON.stringify(d1("SELECT day,reqs,cron FROM usage_daily")));
  check("入站请求与定时任务都被数到", (us?.reqs ?? 0) >= 20 && (us?.cron ?? 0) >= 1, JSON.stringify(us));
  check("D1 行读从 meta 里记上了", (us?.reads ?? 0) > 0, JSON.stringify(us));
  check("单次外呼峰值落在 1～50 之间", (us?.sub_max ?? 0) >= 1 && (us?.sub_max ?? 99) <= 50, JSON.stringify(us));
  await press(BOSS, "m.quota");
  const q = last(BOSS);
  // 页面文案是新写的，跑测时顺手把成品打出来看一眼（数字来自本地库里真实的账）
  console.log(q.split("\n").map((s) => `  ·${s}`).join("\n"));
  check("额度页给出余量、预估与档位对照", q.includes("Cloudflare 额度") && q.includes("100,000") && q.includes("余 ") && q.includes("档位对照") && q.includes("$5"), q.slice(0, 240));
  check("额度页承认看不到 CPU 与 1027", q.includes("1027") && q.includes("近似账"), q.slice(-260));
  await press(BOSS, "m.menu");
  check("控制台首页一行就报出今日请求", /今日请求 \d[\d,]*\/100,000/.test(last(BOSS)), last(BOSS).slice(0, 200));
  check("记账链路自己没漏出异常", cnt("SELECT COUNT(*) AS n FROM logs WHERE kind = 'http.error'") === 0,
    one("SELECT body FROM logs WHERE kind = 'http.error' ORDER BY id DESC LIMIT 1")?.body ?? "");
}

// ---------------------------------------------------------------- 入口

async function main() {
  tg.listen(TG_PORT, "127.0.0.1");
  startDev();
  console.log("等待 wrangler dev 就绪…");
  if (!(await waitForWorker())) {
    console.log("❌ Worker 起不来，看看是不是端口被占或本地 D1 未初始化");
    dev?.kill();
    tg.close();
    restoreVars();
    process.exit(1);
  }
  console.log(`Worker 就绪：${BASE}｜假 Bot API：${TG_PORT}`);
  seed();
  try {
    await tests();
  } finally {
    dev?.kill();
    tg.close();
    restoreVars();
    fs.rmSync(path.join(ROOT, ".smoke.sql"), { force: true });
  }
  console.log(`\n通过 ${pass} 项${fails.length ? `，失败 ${fails.length} 项：\n  - ${fails.join("\n  - ")}` : "，全部通过"}`);
  process.exit(fails.length ? 1 : 0);
}

main().catch((e) => {
  console.error("冒烟脚本自身出错：", e);
  dev?.kill();
  tg.close();
  restoreVars();
  process.exit(2);
});
