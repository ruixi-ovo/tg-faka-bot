/**
 * 后台：自检与日志。
 *
 * 这页集中检查发货前置条件：绑定、权限、通道密钥、待发货订单和数据库体积。
 */
import type { Ctx } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { report } from "../kernel/persist.ts";
import { list as providers, onAir, ready } from "../trade/billing.ts";
import { GROUP_HINT, probeGroup, resend, ship } from "../trade/fulfill.ts";
import { reap, byId } from "../trade/order.ts";
import { one } from "../trade/catalog.ts";
import { expireAfter } from "../kernel/prefs.ts";
import { fmt } from "./kit.ts";

export async function tools(ctx: Ctx, uid: number): Promise<void> {
  const lines: string[] = ["🩺 自检", ""];
  const who = await ctx.bot.who().catch(() => ({}) as { id?: number; username?: string });
  lines.push(who.username ? `机器人：@${who.username}（${who.id ?? "?"}）` : "⚠️ 拿不到机器人信息，检查 TELEGRAM_BOT_TOKEN 与出网。");
  lines.push(who.id === uid ? "✅ 你正在和机器人本人对话" : `· 站长 ID：${ctx.boss}`);

  const goods = await ctx.db.prepare("SELECT id,title,mode,group_id,price,fixed_card FROM goods WHERE state = 'live'").all<{ id: number; title: string; mode: string; group_id: string; price: number; fixed_card: string }>();
  const live = await onAir(ctx.db);
  const all = await providers(ctx.db);

  lines.push("", `支付通道：启用且可用 ${live.length} 条`);
  for (const p of all) {
    if (!p.is_on) continue;
    if (!ready(p)) lines.push(`  ⚠️ ${p.label || p.code}：配置不完整（商户 ID/密钥/地址缺失或仍是占位值）`);
  }

  const stuck = await ctx.db.prepare("SELECT id,order_no,goods_id,uid FROM orders WHERE state = 'paid' ORDER BY id ASC LIMIT 5").all<{ id: number; order_no: string; goods_id: number; uid: number }>();
  lines.push("", stuck.results.length ? `⚠️ 已收款未发货 ${stuck.results.length} 笔（示例：${stuck.results.map((s) => s.order_no).join(", ")}）` : "✅ 没有卡住的订单");

  lines.push("", "商品配置：");
  for (const g of goods.results.slice(0, 12)) {
    const notes: string[] = [];
    if (g.mode === "group" && !g.group_id) notes.push("缺群 ID");
    if (g.mode === "fixed_card" && !g.fixed_card) notes.push("缺固定卡密");
    if (g.mode === "card_pool") {
      const n = (await ctx.db.prepare("SELECT COUNT(*) AS n FROM cards WHERE goods_id = ? AND order_id IS NULL").bind(g.id).first<{ n: number }>())?.n ?? 0;
      if (n === 0) notes.push("卡池空");
      else notes.push(`余 ${n}`);
    }
    lines.push(`  #${g.id} ${g.title.slice(0, 12)} ¥${g.price}${notes.length ? `　⚠️ ${notes.join("、")}` : ""}`);
  }
  if (!goods.results.length) lines.push("  （还没有上架商品）");

  // D1 不开放 pragma（SQLite_AUTH），体积只能从行数与配额看
  const vol = await ctx.db
    .prepare("SELECT (SELECT COUNT(*) FROM orders) AS o, (SELECT COUNT(*) FROM cards) AS c, (SELECT COUNT(*) FROM vouchers) AS v, (SELECT COUNT(*) FROM logs) AS l")
    .first<{ o: number; c: number; v: number; l: number }>();
  lines.push("", `留痕 ${vol?.l ?? 0} 条｜订单 ${vol?.o ?? 0}｜卡密 ${vol?.c ?? 0}｜兑换码 ${vol?.v ?? 0}｜额度余额与档位预估看「📉 额度」`);

  await rewrite(ctx, uid, lines.join("\n"), [
    line(tap("🧾 卡住的订单", "m.stuck"), tap("🔁 清理过期", "m.reap")),
    line(tap("🧽 压缩数据库", "m.vacuum"), tap("📜 日志", "m.logs")),
    line(tap("📉 额度", "m.quota"), tap("🌐 Webhook", "m.hook")),
    line(tap("🏠 控制台", "m.menu")),
  ]);
}

/** 逐群检查机器人权限（拉群型商品必须当过管理员）。 */
export async function groupCheck(ctx: Ctx, uid: number): Promise<void> {
  const goods = await ctx.db.prepare("SELECT id,title,group_id FROM goods WHERE mode = 'group' AND state = 'live'").all<{ id: number; title: string; group_id: string }>();
  if (!goods.results.length) {
    await rewrite(ctx, uid, "没有需要检查的拉群商品。", [line(tap("⬅️ 自检", "m.tools"))]);
    return;
  }
  const out: string[] = ["👥 群权限检查", ""];
  for (const g of goods.results.slice(0, 10)) {
    if (!g.group_id) {
      out.push(`#${g.id} ${g.title}：没填群 ID`);
      continue;
    }
    out.push(`#${g.id} ${g.title}（${g.group_id}）：${GROUP_HINT[await probeGroup(ctx, g.group_id)]}`);
  }
  await rewrite(ctx, uid, out.join("\n"), [line(tap("🔁 再查一次", "m.gcheck"), tap("⬅️ 自检", "m.tools"))]);
}

/** 待发货清单：一键补发，避免让客户干等。 */
export async function stuck(ctx: Ctx, uid: number): Promise<void> {
  const rows = await ctx.db
    .prepare("SELECT o.id,o.order_no,o.goods_id,o.uid,o.provider,g.title,g.mode,g.group_id FROM orders o LEFT JOIN goods g ON g.id = o.goods_id WHERE o.state = 'paid' ORDER BY o.id ASC LIMIT 20")
    .all<{ id: number; order_no: string; goods_id: number; uid: number; provider: string; title: string | null; mode: string | null; group_id: string | null }>();
  if (!rows.results.length) {
    await rewrite(ctx, uid, "没有已收款未发货的订单。", [line(tap("⬅️ 自检", "m.tools"))]);
    return;
  }
  const body = rows.results.map((o) => `#${o.id} ${o.order_no}\n   ${o.title ?? "(商品已删除)"}｜用户 ${o.uid}｜${o.mode ?? "?"}`).join("\n\n");
  await rewrite(ctx, uid, `🧾 待发货 ${rows.results.length} 笔\n\n${body}`, [
    ...rows.results.slice(0, 8).map((o) => line(tap(`🔁 补发 #${o.id}`, `m.fix.${o.id}`))),
    line(tap("⬅️ 自检", "m.tools")),
  ]);
}

export async function fixOrder(ctx: Ctx, uid: number, oid: number): Promise<void> {
  const order = await byId(ctx.db, oid);
  if (!order) {
    await rewrite(ctx, uid, "订单不存在。", [line(tap("⬅️ 返回", "m.stuck"))]);
    return;
  }
  const good = await one(ctx.db, order.goods_id);
  if (!good) {
    await rewrite(ctx, uid, "商品已被删除，无法自动补发。", [line(tap("⬅️ 返回", "m.stuck"))]);
    return;
  }
  if (good.mode === "group" && good.group_id) {
    const note = await resend(ctx, order, good);
    await rewrite(ctx, uid, `补发结果：${note}`, [line(tap("🔁 再补一次", `m.fix.${oid}`)), line(tap("⬅️ 返回", "m.stuck"))]);
    return;
  }
  const res = await ship(ctx, order, good);
  await report(ctx, `[人工补发] 订单 ${order.order_no}：${res.ok ? "成功" : res.reason ?? "失败"}`, "admin.fix");
  await rewrite(ctx, uid, res.ok ? "已补发，请让用户查收。" : `补发未完成：${res.reason ?? ""}`, [line(tap("🔁 重试", `m.fix.${oid}`)), line(tap("⬅️ 返回", "m.stuck"))]);
}

/** 手动跑一次超时清理。 */
export async function reapNow(ctx: Ctx, uid: number): Promise<void> {
  let n = 0;
  for (const p of await providers(ctx.db)) n += await reap(ctx.db, ctx.now - (await expireAfter(ctx, p.code)));
  n += await reap(ctx.db, ctx.now - 3600 * 24);
  await rewrite(ctx, uid, `已关闭 ${n} 笔超时未付订单。`, [line(tap("⬅️ 自检", "m.tools"))]);
}

export async function vacuum(ctx: Ctx, uid: number): Promise<void> {
  try {
    await ctx.db.prepare("VACUUM").run();
    await rewrite(ctx, uid, "数据库已整理完毕。", [line(tap("⬅️ 自检", "m.tools"))]);
  } catch (e) {
    await rewrite(ctx, uid, `整理失败：${(e as Error).message}\nD1 通常会自动整理，这一步不是必须的。`, [line(tap("⬅️ 自检", "m.tools"))]);
  }
}

type LogMode = "all" | "error" | "sale";

const LOG_FILTERS: Array<[LogMode, string]> = [
  ["all", "全部"],
  ["error", "只看异常"],
  ["sale", "只看成交"],
];

function logWhere(mode: LogMode): { sql: string; args: string[] } {
  if (mode === "sale") {
    return { sql: "WHERE kind IN ('ship.card','ship.invite','voucher.spent','member.done')", args: [] };
  }
  if (mode === "error") {
    return {
      sql: "WHERE kind IN ('http.error','tg.callback','tg.redeem_fail','web.redeem_fail','limit','ship.dm_failed','ship.no_goods','ship.no_group','ship.link_failed','ship.empty','ship.fixed_empty','voucher.settle','voucher.ship_pending','hook.pending','hook.bad_sign','hook.bad_money','hook.usdt_ambiguous','admin.failed','member.orphan','member.dead_order','member.expired','web.build_failed')",
      args: [],
    };
  }
  return { sql: "", args: [] };
}

/** 留痕分页（只读，删不掉，出事好回溯；可按异常/成交筛选）。 */
export async function logs(ctx: Ctx, uid: number, at = 1, mode: LogMode = "all"): Promise<void> {
  const PER = 12;
  const filter = logWhere(mode);
  const total = (await ctx.db.prepare(`SELECT COUNT(*) AS n FROM logs ${filter.sql}`).bind(...filter.args).first<{ n: number }>())?.n ?? 0;
  const pages = Math.max(1, Math.ceil(total / PER));
  const cur = Math.min(Math.max(1, at), pages);
  const rows = await ctx.db
    .prepare(`SELECT kind, body, created_at FROM logs ${filter.sql} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .bind(...filter.args, PER, (cur - 1) * PER)
    .all<{ kind: string; body: string; created_at: number }>();
  const body = rows.results.length
    ? rows.results.map((r) => `${fmt(r.created_at)} ${r.kind}\n${r.body.slice(0, 200)}`).join("\n\n")
    : "（还没有符合条件的留痕）";
  const bar = [];
  if (cur > 1) bar.push(tap("◀", `m.logs.${mode}.${cur - 1}`));
  bar.push(tap(`${cur}/${pages}`, `m.logs.${mode}.${cur}`));
  if (cur < pages) bar.push(tap("▶", `m.logs.${mode}.${cur + 1}`));
  const filters = LOG_FILTERS.map(([key, label]) => tap(key === mode ? `✅${label}` : label, `m.logs.${key}.1`));
  await rewrite(ctx, uid, `📜 留痕（${LOG_FILTERS.find(([key]) => key === mode)?.[1] ?? "全部"}）${total} 条\n\n${body}`, [
    line(...filters),
    line(...bar),
    line(tap("🧹 只留最近 500 条", "m.logs.trim"), tap("⬅️ 自检", "m.tools")),
  ]);
}

export async function trimLogs(ctx: Ctx, uid: number): Promise<void> {
  await ctx.db.prepare("DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY id DESC LIMIT 500)").run();
  await logs(ctx, uid, 1, "all");
}

/** Webhook 状态：把「机器人收不到消息」的头号原因直接摊开。 */
export async function hookInfo(ctx: Ctx, uid: number): Promise<void> {
  const info = await ctx.bot
    .call<{ url?: string; pending_update_count?: number; last_error_message?: string; last_error_date?: number; allowed_updates?: string[] }>("getWebhookInfo")
    .catch(() => null);
  const body = info
    ? [
        `回调地址：${info.url || "（未设置）"}`,
        `待处理更新：${info.pending_update_count ?? 0}`,
        info.allowed_updates?.length ? `订阅事件：${info.allowed_updates.join(",")}` : "⚠️ 未订阅事件类型（chat_member 缺失时入群不会自动完成订单）",
        info.last_error_message ? `最近错误：${info.last_error_message}（${fmt(info.last_error_date ?? null)}）` : "最近无错误",
      ].join("\n")
    : "读不到 webhook 信息，可能是 token 不对或出网被限制。";
  await rewrite(ctx, uid, `🌐 Webhook\n\n${body}\n\n部署脚本会设置 chat_member 订阅；如果你在别处改过，重新跑一次 deploy 步骤即可。`, [
    line(tap("🔁 刷新", "m.hook"), tap("⬅️ 自检", "m.tools")),
  ]);
}

/** 直接读一遍通道表原样，排查「按钮不见了」这类问题（密钥只显示有没有）。 */
export async function dumpProviders(ctx: Ctx, uid: number): Promise<void> {
  const rows = await providers(ctx.db);
  await rewrite(ctx, uid, rows.length ? rows.map((r) => `${r.code}｜开关=${r.is_on}｜商户=${r.pid ? "有" : "无"}｜密钥=${r.secret ? "有" : "无"}｜收银台=${r.pay_url ? "有" : "无"}`).join("\n") : "（通道表为空）", [
    line(tap("⬅️ 通道", "m.pay")),
  ]);
}
