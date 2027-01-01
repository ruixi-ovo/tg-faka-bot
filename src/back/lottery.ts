/**
 * 后台：群抽奖。
 *
 * 引擎在 trade/lottery.ts，这里只管控制台那一侧：列表、详情、建场向导、手动开奖、停场、催领。
 * 建场走 flow 注册表向导（跟卡密/兑换码同一套），因为要问的东西有七项，
 * 逐项提问比让站长贴一段 JSON 靠谱得多；答案落在 sessions，中途关聊天窗口也不影响。
 */
import type { Ctx, Lot, Prize } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { byId, drop, list, peek, titleOf } from "../kernel/rooms.ts";
import { MAX_PRIZE, advance, create, lotById, stop, wonList } from "../trade/lottery.ts";
import { live } from "../trade/catalog.ts";
import { define, start, type Cell } from "./flow.ts";
import { fmt, kv, pnum, trace } from "./kit.ts";

const ST: Record<string, string> = { live: "进行中", drawing: "发货中", drawn: "已开奖", off: "已取消" };

/** 开奖条件那句人话（列表页和向导回执共用）。 */
function cond(l: { cap: number; draw_at: number }): string {
  if (l.cap && l.draw_at) return `满 ${l.cap} 人，或 ${fmt(l.draw_at)}`;
  if (l.cap) return `满 ${l.cap} 人自动开`;
  if (l.draw_at) return `${fmt(l.draw_at)} 开`;
  return "手动开";
}

/**
 * 时间解析：+30m / +2h / +3d，或者 2027-01-05 20:00（北京时间，只给日期按 20:00）。
 * 返回 0 = 没设，null = 写错了，调用方重新问。
 */
export function whenOf(raw: string, now: number): number | null {
  const s = raw.trim().toLowerCase();
  if (!s) return 0;
  const rel = s.match(/^\+?(\d{1,4})\s*(m|min|分钟|h|小时|d|天)$/);
  if (rel) {
    const unit = /h|小时/.test(rel[2]) ? 3600 : /d|天/.test(rel[2]) ? 86400 : 60;
    const n = Number(rel[1]) * unit;
    return n > 0 && n <= 30 * 86400 ? now + n : null;
  }
  const m = s.replace(/\//g, "-").replace("t", " ").match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}))?$/);
  if (!m) return null;
  const pad = (x: string, d: string) => (x ?? d).padStart(2, "0");
  const t = Math.floor(Date.parse(`${m[1]}-${pad(m[2], "01")}-${pad(m[3], "01")}T${pad(m[4] ?? "", "20")}:${m[5] ?? "00"}:00+08:00`) / 1000);
  return Number.isNaN(t) ? null : t;
}

/** 上架商品按钮：直接把要送的点出来，别让站长去后台数编号。超过 9 件只列前 9 件，剩下的照样能打字。 */
async function prizeGoods(ctx: Ctx): Promise<Cell[]> {
  const gs = await live(ctx.db);
  return gs.slice(0, 9).map((g) => ({ text: `#${g.id} ${g.title}`.slice(0, 32), val: String(g.id) }));
}

/** 开奖时间给几个常按的档；「今晚」已经过了就换成明晚，不然建完就被定时任务秒开。 */
async function whenCells(ctx: Ctx): Promise<Cell[]> {
  const evening = (plus: number) => `${fmt(ctx.now + plus).slice(0, 11)}20:00`;
  const tonight = evening(0);
  const at = whenOf(tonight, ctx.now) ?? 0;
  const late = at > ctx.now;
  return [
    { text: "半小时后", val: "+30m" },
    { text: "两小时后", val: "+2h" },
    { text: late ? "今晚 20:00" : "明晚 20:00", val: late ? tonight : evening(86400) },
    { text: "满人再开", val: "跳过" },
  ];
}

define({
  id: "lot.new",
  title: "🎲 新建群抽奖",
  steps: [
    {
      k: "gid",
      ask: "抽奖帖发到哪个群？点一个就行；名单里没有你要的那个群，就直接填 ID——私密群 -100 开头，公开群填 @群名，机器人必须在群里。",
      choices: async (ctx) => (await list(ctx, 9)).map((r) => ({ text: `🎯 ${(r.title || r.chat_id).slice(0, 28)}`, val: r.chat_id })),
    },
    {
      k: "goods",
      ask: "奖品是站内哪件商品？点一下就行；上面没有你要的那件，就发商品编号（后台「商品」页第一列）。",
      kind: "num",
      choices: prizeGoods,
    },
    {
      k: "prize",
      ask: `抽几份？只能填 1–${MAX_PRIZE}，份数太多会撞单次调用的子请求上限。`,
      kind: "num",
      choices: () => Promise.resolve([1, 2, 3, 5, 8].map((n) => ({ text: `${n} 份`, val: String(n) }))),
    },
    {
      k: "cap",
      ask: "满多少人自动开奖？不按人数就点「不设人数」，改成手动或按时开。",
      kind: "num",
      opt: true,
      blank: "不设人数上限",
      choices: () => Promise.resolve([10, 20, 50, 100].map((n) => ({ text: `满 ${n} 人`, val: String(n) })).concat({ text: "不设人数", val: "跳过" })),
    },
    { k: "when", ask: "什么时候开奖？\n写 2027-01-05 20:00（北京时间），或者 +30m、+2h、+3d 这种相对时间。\n不定时开奖就点「满人再开」，也可以直接打字。", kind: "text", opt: true, blank: "不定时开奖", choices: whenCells },
    {
      k: "kw",
      ask: "参与关键词。群里有人发这个词就算参与，机器人不会回他。\n只用按钮参与就点「不设关键词」。",
      kind: "text",
      opt: true,
      blank: "只用按钮参与",
      choices: () => Promise.resolve([{ text: "🎲 抽奖", val: "抽奖" }, { text: "我要", val: "我要" }, { text: "上车", val: "上车" }, { text: "不设关键词", val: "跳过" }]),
    },
    {
      k: "memo",
      ask: "抽奖帖里再补一句？活动规则、要求截图之类。没有就点「不加说明」。",
      kind: "text",
      opt: true,
      blank: "不加说明",
      choices: () => Promise.resolve([{ text: "不加说明", val: "跳过" }]),
    },
  ],
  async done(ctx, uid, got, arg) {
    const group = (got.gid || arg || "").trim();
    const draw = whenOf(got.when ?? "", ctx.now);
    if (draw === null) return "开奖时间没看懂（要 2027-01-05 20:00 或 +30m 这种写法）。这场没建，重来一次。";
    const r = await create(ctx, {
      group,
      goods: pnum(got.goods),
      prize: pnum(got.prize, 1),
      cap: pnum(got.cap ?? ""),
      drawAt: draw ?? 0,
      keyword: (got.kw ?? "").trim().slice(0, 40),
      memo: (got.memo ?? "").trim(),
      by: uid,
    });
    if ("err" in r) return r.err;
    await trace(ctx, uid, `建抽奖 ${r.lot.id} → 群 ${group}`);
    const gname = await titleOf(ctx, group);
    return [
      "✅ 抽奖帖已经发到群里了。",
      "",
      kv([
        ["编号", r.lot.id],
        ["群", gname ? `${gname}（${group}）` : group],
        ["份数", `${r.lot.prize} 份`],
        ["开奖", cond(r.lot)],
        ["关键词", r.lot.keyword || "不用"],
      ]),
      "",
      "接下来不用管：满人或到点机器人自己开，剩下的在后台点「现在开奖」。",
      r.warn ? `\n⚠️ ${r.warn}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  },
});

/** 群已经确定了（站长在群里发命令，或从名单点了群名）：跳过第一步，直接从奖品问起。 */
export function newFlow(ctx: Ctx, uid: number, group = ""): Promise<boolean> {
  return group ? start(ctx, uid, "lot.new", group, undefined, { gid: group }) : start(ctx, uid, "lot.new");
}

/**
 * 新建的第一屏：点群名。
 *
 * Telegram 没有「列出机器人所在群」的接口，名单只能靠群消息和 my_chat_member 自己攒，
 * 所以这里显示的是「我进过、而且没被我标记为已退出的群」。名单空着不等于机器人不在任何群里，
 * 可能只是还没人在群里说话 —— 所以下面必须留手填和「群里发 /抽奖」两条路。
 */
export async function pick(ctx: Ctx, uid: number): Promise<void> {
  const rooms = await list(ctx, 12);
  if (!rooms.length) {
    await rewrite(ctx, uid, [
      "🎲 新建一场抽奖",
      "",
      "我手上还没有可用的群。Telegram 不让我列出自己的群，只有被人拉进群、或群里有人说话，我才认得一个群。",
      "",
      "两个办法：",
      "1）把我拉进群（给管理员，不然发不出帖），然后在群里发一句 /抽奖，群 ID 我自动带上；",
      "2）你已经知道群 ID，点下面手填。私密群是 -100 开头，公开群填 @群名。",
    ].join("\n"), [line(tap("✍️ 手填群 ID", "m.lot.manual"), tap("⬅️ 返回抽奖页", "m.lot"))]);
    return;
  }
  await rewrite(
    ctx,
    uid,
    [
      "🎲 新建一场抽奖",
      "",
      "先点群。下面这些是我目前在里面的群，按最近有动静的排。",
      "",
      ...rooms.map((r) => `· ${r.title || "（还没抓到群名）"}　${r.chat_id}`),
      "",
      "名单里没有你要的那个群，就是我还不在里面：让群主把我拉进群再发 /抽奖。",
    ].join("\n"),
    [...rooms.map((r) => line(tap(`🎯 ${(r.title || r.chat_id).slice(0, 40)}`, `m.lot.pick.${r.id}`))), line(tap("✍️ 我知道群 ID，手填", "m.lot.manual"), tap("⬅️ 返回", "m.lot"))],
  );
}

/** 点了群名：先问一次 getChat 确认我还在里面，再进向导。被踢了不一定收得到事件，事前确认才算数。 */
export async function pickGo(ctx: Ctx, uid: number, id: number): Promise<void> {
  const room = await byId(ctx, id);
  if (!room) {
    await rewrite(ctx, uid, "这个群不在名单里了，重新选一次。", [line(tap("🔁 重选群", "m.lot.new"), tap("⬅️ 返回抽奖页", "m.lot"))]);
    return;
  }
  if (!(await peek(ctx, room.chat_id))) {
    await drop(ctx, room.chat_id);
    await trace(ctx, uid, `抽奖选群失败：不在 ${room.chat_id}`);
    await rewrite(
      ctx,
      uid,
      [
        `我已经不在「${room.title || room.chat_id}」里了，名单先给你划掉。`,
        "",
        "要在这里开抽奖，得让群主把我重新拉进群、给个管理员，然后在群里发一句 /抽奖 —— 那样群 ID 我自己带，不用你填。",
      ].join("\n"),
      [line(tap("🔁 重选群", "m.lot.new"), tap("⬅️ 返回抽奖页", "m.lot"))],
    );
    return;
  }
  await newFlow(ctx, uid, room.chat_id);
}

/** 站长在群里发 /抽奖：把他拽进私聊向导，群 ID 已经填好。群里来回问参数会刷屏。 */
export function command(ctx: Ctx, uid: number, group: string): Promise<boolean> {
  return newFlow(ctx, uid, group);
}

export async function page(ctx: Ctx, uid: number): Promise<void> {
  const r = await ctx.db
    .prepare(
      `SELECT l.id,l.group_id,l.goods_id,l.prize,l.cap,l.draw_at,l.state,l.created_at,l.drawn_at,g.title AS name,
         (SELECT COUNT(*) FROM entries e WHERE e.lottery_id = l.id) AS n,
         (SELECT COUNT(*) FROM prizes p WHERE p.lottery_id = l.id AND p.state <> 'void') AS w,
         (SELECT COUNT(*) FROM prizes p WHERE p.lottery_id = l.id AND p.state = 'held') AS h
       FROM lotteries l LEFT JOIN goods g ON g.id = l.goods_id ORDER BY l.id DESC LIMIT 10`,
    )
    .all<{ id: number; group_id: string; name: string | null; prize: number; cap: number; draw_at: number; state: string; created_at: number; n: number; w: number; h: number }>();
  const rows = r.results.length
    ? r.results.map((l) => `#${l.id} ${l.name ?? "（商品已删）"} ×${l.prize}｜${ST[l.state] ?? l.state}｜${l.n} 人｜中 ${l.w}${l.h ? `（待补 ${l.h}）` : ""}｜${cond(l)}`)
    : ["（还没有建过抽奖）"];
  await rewrite(ctx, uid, ["🎲 群抽奖", "", ...rows, "", "奖品从这件商品的库存里出：卡密池扣卡，拉群发一次性链接。", "中奖的人必须私聊过机器人才能收到货，没私聊的奖品先挂着，等他来领。"].join("\n"), [
    line(tap("✨ 新建一场", "m.lot.new")),
    ...r.results.slice(0, 5).map((l) => line(tap(`#${l.id} ${l.name ?? "商品"}｜${ST[l.state] ?? l.state}`, `m.lot.info.${l.id}`))),
  ]);
}

export async function detail(ctx: Ctx, uid: number, id: number): Promise<void> {
  const l = await lotById(ctx.db, id);
  if (!l) {
    await rewrite(ctx, uid, "这场抽奖不存在了。", [line(tap("⬅️ 抽奖列表", "m.lot"))]);
    return;
  }
  const won = await wonList(ctx.db, id);
  const gname = await goodsTitle(ctx, l.goods_id);
  const n = (await ctx.db.prepare("SELECT COUNT(*) AS n FROM entries WHERE lottery_id = ?").bind(id).first<{ n: number }>())?.n ?? 0;
  const held = won.filter((p) => p.state === "held");
  const body = [
    `🎲 抽奖 #${l.id}｜${ST[l.state] ?? l.state}`,
    "",
    kv([
      ["群", l.group_id],
      ["奖品", `${gname} × ${l.prize} 份`],
      ["开奖", cond(l)],
      ["关键词", l.keyword || "不用"],
      ["发帖", `${fmt(l.created_at)}｜消息 ${l.msg_id || "未发出"}`],
      ["开奖于", fmt(l.drawn_at ?? null)],
    ]),
    "",
    `参与 ${n} 人`,
    won.length ? `中奖：${won.map((p) => `${p.handle ? `@${p.handle}` : p.uid}${p.state === "shipped" ? " 已发货" : " 待领取"}`).join("、")}` : "还没开奖。",
    held.length ? `\n${held.length} 份还没到手：多半是这些人没私聊过机器人，也可能当时缺货。他们私聊发 /start 就自动补。` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const btns = [line(tap("⬅️ 抽奖列表", "m.lot"))];
  if (l.state === "live") btns.unshift(line(tap("🎁 现在开奖", `m.lot.draw.${l.id}`), tap("🚫 停掉", `m.lot.stop.${l.id}`)));
  else if (l.state === "drawing") btns.unshift(line(tap("▶️ 继续发货", `m.lot.draw.${l.id}`), tap("🚫 停掉", `m.lot.stop.${l.id}`)));
  if (held.length) btns.unshift(line(tap(`📣 催这 ${held.length} 个人私聊`, `m.lot.poke.${l.id}`)));
  await rewrite(ctx, uid, body, btns);
}

async function goodsTitle(ctx: Ctx, gid: number): Promise<string> {
  const g = await ctx.db.prepare("SELECT title FROM goods WHERE id = ?").bind(gid).first<{ title: string }>();
  return g ? `${g.title}（#${gid}）` : `商品 #${gid}（已删除）`;
}

/** 手动开奖：当场能发几份发几份，剩下的下一次定时任务接着搬。 */
export async function drawNow(ctx: Ctx, uid: number, id: number): Promise<void> {
  const l = await lotById(ctx.db, id);
  if (!l) {
    await rewrite(ctx, uid, "这场抽奖不存在了。", [line(tap("⬅️ 抽奖列表", "m.lot"))]);
    return;
  }
  if (l.state === "drawn" || l.state === "off") {
    await detail(ctx, uid, id);
    return;
  }
  await trace(ctx, uid, `手动开奖 ${id}`);
  await advance(ctx, { ...l, state: l.state === "drawing" ? "drawing" : "live" });
  await detail(ctx, uid, id);
}

export async function stopGo(ctx: Ctx, uid: number, id: number): Promise<void> {
  await trace(ctx, uid, `停抽奖 ${id}`);
  const msg = await stop(ctx, id);
  await rewrite(ctx, uid, msg, [line(tap("⬅️ 抽奖列表", "m.lot"))]);
}

/** 挨个私信待领取的人：把「先私聊机器人」这句话主动送到他眼前。 */
export async function poke(ctx: Ctx, uid: number, id: number): Promise<void> {
  const held = await ctx.db.prepare(`SELECT id,lottery_id,uid,goods_id,state,order_id,created_at,shipped_at FROM prizes WHERE lottery_id = ? AND state = 'held' LIMIT 12`).bind(id).all<Prize>();
  if (!held.results.length) {
    await detail(ctx, uid, id);
    return;
  }
  let sent = 0;
  for (const p of held.results) {
    const ok = await ctx.bot.say(p.uid, "你中的奖还没发出去。机器人不能主动找没私聊过的人，回一句 /start 我就把货给你。").then(() => true).catch(() => false);
    if (ok) sent++;
  }
  await trace(ctx, uid, `催领 ${id} → ${sent}/${held.results.length}`);
  await rewrite(ctx, uid, `待领取 ${held.results.length} 人，成功提醒 ${sent} 人。\n没提醒到的就是彻底联系不上，只能等他自己来找机器人。`, [line(tap("⬅️ 返回详情", `m.lot.info.${id}`))]);
}

/** m.lot.* 的唯一入口：act 是子页名，id 是抽奖编号。 */
export async function router(ctx: Ctx, uid: number, act: string, id: number): Promise<void> {
  switch (act) {
    case "info":
      return detail(ctx, uid, id);
    case "draw":
      return drawNow(ctx, uid, id);
    case "stop":
      return stopGo(ctx, uid, id);
    case "poke":
      return poke(ctx, uid, id);
    default:
      return page(ctx, uid);
  }
}
