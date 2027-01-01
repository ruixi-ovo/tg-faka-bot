/**
 * 群内抽奖。
 *
 * 场景是站长在客户群里说一句「今晚抽 3 个 LXC」，机器人发帖、数人、开奖、私信发货。
 * 三条约束决定了实现形状：
 *
 * 1）奖品就是站内一件商品，不另设奖池。开奖 = 给中奖者建一笔 0 元订单再交给 ship()，
 *    卡密池扣卡、拉群发一次性链接、缺货留单待补，跟单买走完全相同的链路（见 fulfill.ts）。
 * 2）免费档只有 10 万请求/天、单请求 50 个子请求，所以一处都不轮询：
 *    满人开奖在「跨过阈值的那一次点击」里就地办完；定时开奖挂在已有的 10 分钟 cron 上，
 *    一次一条带索引的查询；群里的普通消息除关键词命中外不查业务表（关键词在 isolate 缓存 5 秒，群名单 5 分钟）。
 * 3）机器人发不出私信给「从没私聊过它」的人，这是 Telegram 的硬规则。所以中奖先试发一次私信，
 *    发不出去就把奖品挂成 held，等他自己 /start 再补发 —— 库存不白扣，人也不白中奖。
 *
 * 一次开奖最多处理 BATCH 份，剩下的留给下一次 cron 接力；份数上限 8，
 * 是为了让「建单 + 占卡 + 私信 + 留痕」这一串子请求稳稳落在单请求 50 个的墙内。
 */
import type { Ctx, Good, Lot, Order, Prize, TgCallback, TgMessage } from "../model.ts";
import { botHandle, isBoss } from "../kernel/runtime.ts";
import { board, href, line, tap } from "../kernel/telegram.ts";
import { allow, forget, memo, note, report } from "../kernel/persist.ts";
import { peek } from "../kernel/rooms.ts";
import { one } from "./catalog.ts";
import { byId as orderById, open, settle } from "./order.ts";
import { probeGroup, ship } from "./fulfill.ts";

export const MAX_PRIZE = 8;
const BATCH = 4;
const LOT_FIELDS = "id,group_id,goods_id,prize,keyword,cap,draw_at,note,state,msg_id,created_by,created_at,drawn_at";
const PRIZE_FIELDS = "id,lottery_id,uid,goods_id,state,order_id,created_at,shipped_at";

/** 群 ID 可能是 -100 数字，也可能是公开群的 @名字。 */
const chat = (s: string): number | string => (/^-?\d+$/.test(s) ? Number(s) : s);
const zh = (t: number): string => new Date((t + 8 * 3600) * 1000).toISOString().slice(0, 16).replace("T", " ");
const nameOf = (p: Prize): string => (p.handle ? `@${p.handle}` : `${p.uid}`);

export async function lotById(db: D1Database, id: number): Promise<Lot | null> {
  return db.prepare(`SELECT ${LOT_FIELDS} FROM lotteries WHERE id = ?`).bind(id).first<Lot>();
}

export function wonList(db: D1Database, id: number): Promise<Prize[]> {
  return db
    .prepare(
      `SELECT p.id, p.lottery_id, p.uid, p.goods_id, p.state, p.order_id, p.created_at, p.shipped_at, e.handle
       FROM prizes p LEFT JOIN entries e ON e.lottery_id = p.lottery_id AND e.uid = p.uid
       WHERE p.lottery_id = ? AND p.state <> 'void' ORDER BY p.id`,
    )
    .bind(id)
    .all<Prize>()
    .then((r) => r.results);
}

async function count(db: D1Database, id: number): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM entries WHERE lottery_id = ?").bind(id).first<{ n: number }>())?.n ?? 0;
}

// ---------------------------------------------------------------- 文案
// 群里那些话是要真人读的：短句、把规则说完、不堆感叹号。

function cond(l: Lot): string {
  if (l.cap && l.draw_at) return `满 ${l.cap} 人立刻开，没满到点也开（${zh(l.draw_at)}）`;
  if (l.cap) return `满 ${l.cap} 人自动开奖`;
  if (l.draw_at) return `${zh(l.draw_at)} 开奖`;
  return "站长点「现在开奖」才开";
}

function postText(l: Lot, g: Good, handle: string): string {
  const how = l.keyword ? `点下面的按钮，或者在群里发「${l.keyword}」` : "点下面的按钮";
  return [
    `🎁 抽奖｜${g.title} × ${l.prize} 份`,
    "",
    `${how}就能参与，一人一份，多点没用。`,
    cond(l),
    l.note,
    "",
    `📌 中奖是机器人私信发货。还没私聊过机器人的，先戳 ${handle ? `@${handle}` : "机器人"} 发一句 /start。`,
    "没私聊过的话私信发不出去，只能等你自己来找机器人领。",
  ]
    .filter(Boolean)
    .join("\n");
}

function drawText(l: Lot, g: Good, won: Prize[], total: number, handle: string): string {
  const held = won.filter((p) => p.state === "held").length;
  return [
    `🎉 开奖｜${g.title} × ${l.prize} 份`,
    "",
    `中奖：${won.map(nameOf).join("、") || "（这场没人中奖）"}`,
    `一共 ${total} 人参与。`,
    "",
    "私信已经发了，拿到手记得存好。",
    `没收到私信的，${handle ? `点 @${handle}` : "私聊机器人"} 发 /start 就能补发，中奖记录一直给你留着。`,
    held ? `还有 ${held} 份没到货，是库存或私信的问题，补齐后私聊机器人就会发给你。` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function rows(ctx: Ctx, l: Lot) {
  const h = botHandle(ctx);
  const out = [line(tap(l.state === "live" ? "🎉 参与抽奖" : "✅ 已开奖", l.state === "live" ? `l.join.${l.id}` : `l.done.${l.id}`))];
  if (l.state === "live") out.push(line(tap("🎁 现在开奖", `l.draw.${l.id}`)));
  if (h) out.push([href("🤖 私聊机器人领货", `https://t.me/${h}?start=lot`)]);
  return out;
}

// ---------------------------------------------------------------- 建场与停场

export interface Draft {
  group: string;
  goods: number;
  prize: number;
  cap: number;
  drawAt: number;
  keyword: string;
  memo: string;
  by: number;
}

export async function create(ctx: Ctx, d: Draft): Promise<{ lot: Lot; warn: string } | { err: string }> {
  if (!d.group) return { err: "群 ID 是空的。公开群填 @群名，私密群填 -100 开头的数字。" };
  if (d.prize < 1 || d.prize > MAX_PRIZE) return { err: `份数只能填 1–${MAX_PRIZE}。要发更多就分几场。` };
  const g = await one(ctx.db, d.goods);
  if (!g || g.state !== "live") return { err: "没有这件商品，或者它已经下架了。后台「商品」页里能看到编号。" };
  const dup = await ctx.db.prepare("SELECT id FROM lotteries WHERE group_id = ? AND state IN ('live','drawing')").bind(d.group).first<{ id: number }>();
  if (dup) return { err: `这个群已经有一场在跑了（编号 ${dup.id}）。一个群同时只留一条抽奖帖，先把它停掉。` };

  // 发帖前先问一次 getChat：机器人不在群里就当场说清楚，别等发失败才知道，也别留一条 off 场次脏列表
  const seen = await peek(ctx, d.group);
  if (!seen) return { err: `我不在 ${d.group} 这个群里，或者这个 ID 不存在（Telegram 说查不到）。把我拉进群再建一次；最省事的是直接在群里发一句 /抽奖，群 ID 会自动带上。` };
  if (seen.kind === "private") return { err: "这串数字是一个用户的私聊 ID，抽奖只能开在群里。" };
  if (seen.kind === "channel") return { err: "这是一个频道，不是群——频道里没人能点「参与」。换一个群。" };

  const r = await ctx.db
    .prepare(`INSERT INTO lotteries (group_id,goods_id,prize,keyword,cap,draw_at,note,state,created_by,created_at) VALUES (?,?,?,?,?,?,?,'live',?,?) RETURNING ${LOT_FIELDS}`)
    .bind(d.group, d.goods, d.prize, d.keyword, d.cap, d.drawAt, d.memo, d.by, ctx.now)
    .first<Lot>();
  if (!r) return { err: "没写进去，再试一次。" };

  let mid = 0;
  let why = "";
  try {
    mid = (await ctx.bot.say(chat(r.group_id), postText(r, g, botHandle(ctx)), { reply_markup: board(rows(ctx, r)) })).message_id;
  } catch (e) {
    why = (e as Error).message;
  }
  if (!mid) {
    await ctx.db.prepare("UPDATE lotteries SET state = 'off', drawn_at = ? WHERE id = ?").bind(ctx.now, r.id).run();
    forget("lot.");
    return { err: `群消息发不出去${why ? `（${why.slice(0, 80)}）` : ""}。把机器人拉进群再建一次，群 ID 也核对一下。` };
  }
  await ctx.db.prepare("UPDATE lotteries SET msg_id = ? WHERE id = ?").bind(mid, r.id).run();
  forget("lot.");
  await note(ctx, `[抽奖开始] ${r.id}｜群 ${r.group_id}｜奖品 ${g.title} × ${r.prize}｜${cond(r)}`, "lot.new");

  let warn = "";
  if (g.mode === "group") {
    const probe = await probeGroup(ctx, g.group_id);
    if (probe !== "ok") warn = `奖品是拉群型商品，但机器人在奖品群里不是管理员（${probe === "notadmin" ? "发不出一入群链接" : "暂时问不到身份"}）。先去商品页把群权限配好，否则中了奖发不出去。`;
  }
  return { lot: { ...r, msg_id: mid }, warn };
}

export async function stop(ctx: Ctx, id: number): Promise<string> {
  const l = await lotById(ctx.db, id);
  if (!l) return "这场抽奖不存在了。";
  if (l.state === "off") return "这场已经停过了。";
  await ctx.db.prepare("UPDATE lotteries SET state = 'off', drawn_at = ? WHERE id = ? AND state <> 'drawn'").bind(ctx.now, id).run();
  forget("lot.");
  if (l.msg_id) await ctx.bot.edit(chat(l.group_id), l.msg_id, `🚫 这场抽奖取消了。\n已经中奖的人不受影响，私聊机器人照常领。`).catch(() => {});
  await note(ctx, `[抽奖取消] ${id}｜群 ${l.group_id}｜奖品商品 ${l.goods_id}`, "lot.stop");
  return "已经停掉了。群里那条消息改成「已取消」，已经中的奖还能领。";
}

// ---------------------------------------------------------------- 参与

/** 返回一句提示；cap 命中时把「该开奖了」交给调用方，因为这次点击正好跨过阈值。 */
async function enter(ctx: Ctx, l: Lot, uid: number, handle: string): Promise<{ tip: string; hit: boolean }> {
  if (l.state !== "live") return { tip: l.state === "drawn" ? "这场已经开奖了" : "这场已经结束了", hit: false };
  const r = await ctx.db.prepare("INSERT OR IGNORE INTO entries (lottery_id,uid,handle,joined_at) VALUES (?,?,?,?)").bind(l.id, uid, handle, ctx.now).run();
  const first = (r.meta?.changes ?? 0) > 0;
  const n = await count(ctx.db, l.id);
  return { tip: `${first ? "已记上" : "你已经参与过了"}，现在 ${n} 人`, hit: first && !!l.cap && n >= l.cap };
}

/** 群里的按钮都从这里进（帖子被转发的话私聊里点也走同一条）。 */
export async function tapIn(ctx: Ctx, cb: TgCallback, data: string): Promise<void> {
  const p = data.split(".");
  const l = await lotById(ctx.db, Number.parseInt(p[2] ?? "", 10) || 0);
  if (!l) {
    await ctx.bot.answer(cb.id, "这场抽奖不存在了");
    return;
  }
  const handle = cb.from.username ?? cb.from.first_name ?? "";
  if (p[1] === "join") {
    const { tip, hit } = await enter(ctx, l, cb.from.id, handle);
    await ctx.bot.answer(cb.id, tip);
    if (hit) await advance(ctx, l);
    return;
  }
  if (p[1] === "draw") {
    if (l.state !== "live") {
      await ctx.bot.answer(cb.id, "已经开过奖了");
      return;
    }
    // 手动开奖是管理动作。站长直接放行，其他人要真在群里是管理员：一次点击换一条 getChatMember。
    if (!isBoss(ctx, cb.from.id)) {
      if (!(await allow(ctx.db, "lotdraw", cb.from.id, 5, 60))) {
        await ctx.bot.answer(cb.id, "点得太快了");
        return;
      }
      const st = await ctx.bot
        .member(chat(l.group_id), cb.from.id)
        .then((m) => m.status ?? "")
        .catch(() => "error");
      if (st !== "administrator" && st !== "creator") {
        await ctx.bot.answer(cb.id, "只有群管理员能提前开奖");
        return;
      }
    }
    await ctx.bot.answer(cb.id, `开始开奖，已参与 ${await count(ctx.db, l.id)} 人`);
    await advance(ctx, l);
    return;
  }
  if (p[1] === "done") {
    await ctx.bot.answer(cb.id, "已经开奖了，中奖的话私聊机器人领奖");
    return;
  }
  await ctx.bot.answer(cb.id, "按钮已失效");
}

/** 群里的文本消息：只认参与关键词，其它一概不看库（关键词表在 isolate 缓存 5 秒）。 */
export async function shout(ctx: Ctx, msg: TgMessage): Promise<void> {
  const raw = (msg.text ?? "").trim();
  if (!raw) return;
  const idx = await memo("lot.keys", 5000, () =>
    ctx.db
      .prepare("SELECT group_id AS g, id, keyword AS kw FROM lotteries WHERE state = 'live' AND keyword <> ''")
      .all<{ g: string; id: number; kw: string }>()
      .then((r) => r.results),
  );
  const hit = idx.find((x) => x.g === String(msg.chat.id) && matches(raw, x.kw));
  if (!hit) return;
  const uid = msg.from?.id ?? 0;
  if (!uid || isBoss(ctx, uid)) return; // 站长自己别把奖抽走
  const l = await lotById(ctx.db, hit.id);
  if (!l) {
    forget("lot.");
    return;
  }
  const { tip, hit: reached } = await enter(ctx, l, uid, msg.from?.username ?? "");
  await note(ctx, `[抽奖参与] ${l.id} 关键词 ${uid}｜${tip}`, "lot.join");
  if (reached) await advance(ctx, l);
}

/** 关键词匹配：去掉标点后整条等于关键词，或者短消息里带着它。宁可漏也别在群里瞎接话。 */
export function matches(raw: string, kw: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[\s。！!？?，,、.~～]+/g, "");
  const a = norm(raw);
  const b = norm(kw);
  return !!b && (a === b || (a.length <= 60 && a.includes(b)));
}

// ---------------------------------------------------------------- 开奖

/** 幂等推进：live → drawing 只抢得到一次，然后把缺的份数一批批补齐，齐了收尾。 */
export async function advance(ctx: Ctx, l: Lot): Promise<void> {
  if (l.state === "live") {
    const got = await ctx.db.prepare("UPDATE lotteries SET state = 'drawing', drawn_at = ? WHERE id = ? AND state = 'live' RETURNING id").bind(ctx.now, l.id).first<{ id: number }>();
    if (!got) return; // 同一秒被点两次，只有一次往下走
    forget("lot.");
  } else if (l.state !== "drawing") {
    return;
  }

  const g = await one(ctx.db, l.goods_id);
  if (!g) {
    await closeOut(ctx, l, []);
    return;
  }

  const filled = (await ctx.db.prepare("SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ? AND state <> 'void'").bind(l.id).first<{ n: number }>())?.n ?? 0;
  let need = Math.max(0, l.prize - filled);
  if (need) {
    const cands = await ctx.db
      .prepare(
        `SELECT e.uid, e.handle FROM entries e WHERE e.lottery_id = ? AND e.uid NOT IN (SELECT uid FROM prizes WHERE lottery_id = ?)
         ORDER BY RANDOM() LIMIT ?`,
      )
      .bind(l.id, l.id, Math.min(need, BATCH))
      .all<{ uid: number; handle: string }>();
    if (!cands.results.length) need = 0;
    for (const c of cands.results) {
      const ins = await ctx.db.prepare("INSERT OR IGNORE INTO prizes (lottery_id,uid,goods_id,state,created_at) VALUES (?,?,?,'held',?)").bind(l.id, c.uid, l.goods_id, ctx.now).run();
      if (!(ins.meta?.changes ?? 0)) continue;
      const pr = await ctx.db.prepare(`SELECT ${PRIZE_FIELDS} FROM prizes WHERE lottery_id = ? AND uid = ?`).bind(l.id, c.uid).first<Prize>();
      if (!pr) continue;
      // 先发一句中奖通知探能不能私信：发得出去才当场发货，发不出去就挂着等他来私聊
      const reachable = await ctx.bot
        .say(c.uid, winText(g, l))
        .then(() => true)
        .catch(() => false);
      if (reachable) await deliver(ctx, pr, g);
    }
  }

  const left = l.prize - ((await ctx.db.prepare("SELECT COUNT(*) AS n FROM prizes WHERE lottery_id = ? AND state <> 'void'").bind(l.id).first<{ n: number }>())?.n ?? 0);
  const more = left > 0 && (await ctx.db.prepare("SELECT 1 AS x FROM entries WHERE lottery_id = ? AND uid NOT IN (SELECT uid FROM prizes WHERE lottery_id = ?) LIMIT 1").bind(l.id, l.id).first());
  if (left > 0 && more) {
    await note(ctx, `[抽奖分批] ${l.id} 还差 ${left} 份，下一次定时任务接着发`, "lot.batch");
    return; // 状态留在 drawing，等 cron 接力
  }
  await closeOut(ctx, l, await wonList(ctx.db, l.id));
}

function winText(g: Good, l: Lot): string {
  return `🎉 你中了「${g.title}」，这场一共 ${l.prize} 份。\n\n货就在下一条消息里，记得存好。`;
}

async function closeOut(ctx: Ctx, l: Lot, won: Prize[]): Promise<void> {
  await ctx.db.prepare("UPDATE lotteries SET state = 'drawn', drawn_at = ? WHERE id = ? AND state IN ('live','drawing')").bind(ctx.now, l.id).run();
  forget("lot.");
  const g = await one(ctx.db, l.goods_id);
  const total = await count(ctx.db, l.id);
  if (l.msg_id && g) {
    await ctx.bot
      .edit(chat(l.group_id), l.msg_id, drawText(l, g, won, total, botHandle(ctx)), { reply_markup: board(rows(ctx, { ...l, state: "drawn" })) })
      .catch(() => {});
  }
  const held = won.filter((p) => p.state === "held").length;
  await report(ctx, `[抽奖开奖] ${l.id}｜${g?.title ?? `商品 ${l.goods_id}`}｜中奖 ${won.length} 人，待补发 ${held} 份｜参与 ${total} 人`, "lot.drawn");
}

// ---------------------------------------------------------------- 发货与领取

/** 一份奖品的发货。能复用旧单就复用，失败保持 held 等下一次重试。 */
async function deliver(ctx: Ctx, pr: Prize, g: Good): Promise<boolean> {
  if (pr.state === "shipped") return true;
  let o: Order | null = pr.order_id ? await orderById(ctx.db, pr.order_id) : null;
  if (!o || o.state === "dead") {
    // price 传 0：中奖单不是收入，别混进后台统计的成交额
    o = await open(ctx, pr.uid, { ...g, price: 0 }, "lotto", "lotto", "", true);
    if (!o) return false;
    await ctx.db.prepare("UPDATE prizes SET order_id = ? WHERE id = ?").bind(o.id, pr.id).run();
  }
  if (o.state === "open") {
    const paid = await settle(ctx.db, o.order_no, ctx.now);
    if (!paid) return false;
    o = paid;
  }
  if (o.state === "done") {
    await markShipped(ctx, pr.id, o.id);
    return true;
  }
  const res = await ship(ctx, o, g, { quiet: true, word: "抽奖中奖" });
  if (!res.ok) return false;
  await markShipped(ctx, pr.id, o.id);
  return true;
}

function markShipped(ctx: Ctx, id: number, orderId: number): Promise<unknown> {
  return ctx.db.prepare("UPDATE prizes SET state = 'shipped', order_id = ?, shipped_at = ? WHERE id = ? AND state = 'held'").bind(orderId, ctx.now, id).run();
}

/**
 * 私聊里捞这个人欠着的奖品。/start 和「不知道你要干嘛」那条兜底分支都会调，
 * 一次一条索引查询；没中奖记录的人只多花 1 行读。
 */
export async function claim(ctx: Ctx, uid: number): Promise<{ got: number; stuck: number }> {
  const held = await ctx.db.prepare(`SELECT ${PRIZE_FIELDS} FROM prizes WHERE uid = ? AND state = 'held' ORDER BY id LIMIT 4`).bind(uid).all<Prize>();
  if (!held.results.length) return { got: 0, stuck: 0 };
  let got = 0;
  let stuck = 0;
  for (const pr of held.results) {
    const g = await one(ctx.db, pr.goods_id);
    if (!g || !(await deliver(ctx, pr, g))) stuck++;
    else got++;
  }
  await note(ctx, `[抽奖补发] ${uid}｜补成 ${got} 份，仍发不出 ${stuck} 份`, "lot.claim");
  return { got, stuck };
}

/** 定时任务：到点该开的、上一批没发完的，一条查询捞出来推进。 */
export async function sweep(ctx: Ctx): Promise<number> {
  const due = await ctx.db
    .prepare(`SELECT ${LOT_FIELDS} FROM lotteries WHERE state = 'drawing' OR (state = 'live' AND draw_at > 0 AND draw_at <= ?) ORDER BY id LIMIT 3`)
    .bind(ctx.now)
    .all<Lot>();
  for (const l of due.results) await advance(ctx, l);
  return due.results.length;
}
