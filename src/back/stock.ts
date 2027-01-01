/**
 * 后台：卡密池。
 *
 * 每款商品一个池子，cards.goods_id 绑定，跨商品不会串号。
 * 领取动作在 trade/fulfill.ts 里用单条 UPDATE…WHERE order_id IS NULL 完成，
 * 这里只负责进（导入）与看（预览/导出/清理）。
 */
import type { Ctx } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { report } from "../kernel/persist.ts";
import { one } from "../trade/catalog.ts";
import { arm, clearArm, pager, pnum, takeArm } from "./kit.ts";
import { define, start } from "./flow.ts";

const PER = 10;

export interface PoolTab {
  tab: "new" | "used";
  page: number;
}

export async function page(ctx: Ctx, uid: number, gid: number, tab: "new" | "used" = "new", at = 1): Promise<void> {
  const g = await one(ctx.db, gid);
  if (!g) {
    await rewrite(ctx, uid, "商品不存在。", [line(tap("⬅️ 商品列表", "m.goods"))]);
    return;
  }
  const tally =
    (await ctx.db
      .prepare("SELECT COALESCE(SUM(order_id IS NULL), 0) AS n, COALESCE(SUM(order_id IS NOT NULL), 0) AS u FROM cards WHERE goods_id = ?")
      .bind(gid)
      .first<{ n: number; u: number }>()) ?? { n: 0, u: 0 };
  const total = tab === "new" ? tally.n : tally.u;
  const pages = Math.max(1, Math.ceil(total / PER));
  const cur = Math.min(Math.max(1, at), pages);
  const rows = await ctx.db
    .prepare(
      `SELECT id, secret, order_id FROM cards WHERE goods_id = ? AND ${tab === "new" ? "order_id IS NULL" : "order_id IS NOT NULL"} ORDER BY id ASC LIMIT ? OFFSET ?`,
    )
    .bind(gid, PER, (cur - 1) * PER)
    .all<{ id: number; secret: string; order_id: number | null }>();

  const body = [
    `🎫 ${g.title} 卡密池`,
    "",
    `未使用 ${tally.n} ｜ 已使用 ${tally.u}`,
    tab === "new" ? "领取顺序：编号从小到大" : "已绑定订单",
    "",
    ...(rows.results.length
      ? rows.results.map((r) => `#${r.id}  ${r.secret.length > 40 ? `${r.secret.slice(0, 40)}…` : r.secret}${r.order_id ? ` → 订单 ${r.order_id}` : ""}`)
      : [tab === "new" ? "（空）" : "（还没有发放记录）"]),
  ].join("\n");

  const btns = [
    line(tap(`📥 批量导入`, `m.cards.in.${gid}`), tap(`📤 导出未用`, `m.cards.ex.${gid}`)),
    line(tap(tab === "new" ? "✅ 未使用" : "・未使用", `m.cards.${gid}.new.1`), tap(tab === "used" ? "✅ 已使用" : "・已使用", `m.cards.${gid}.used.1`)),
  ];
  if (total > PER) btns.push(...pager(cur, pages, (p) => `m.cards.${gid}.${tab}.${p}`));
  btns.push(line(tap("🧹 清空未用", `m.cards.cu.${gid}`), tap("♻️ 去重", `m.cards.dd.${gid}`)));
  btns.push(line(tap("🗑 删单张", `m.cards.pick.${gid}`), tap("⬅️ 返回商品", `m.good.${gid}`)));
  await rewrite(ctx, uid, body, btns);
}

/** 导入：整段粘贴，一行一枚。 */
define({
  id: "cards.paste",
  title: "📥 导入卡密",
  steps: [{ k: "body", ask: "把卡密一行一枚贴上来（最多 2000 行）。\n重复的会自动跳过。", kind: "multi" }],
  async done(ctx, uid, got, arg) {
    const gid = pnum(arg);
    const r = await pour(ctx, gid, got.body);
    return `导入了 ${r.added} 枚，跳过重复 ${r.dup} 枚，忽略空行 ${r.blank} 行。`;
  },
});

export async function pour(ctx: Ctx, gid: number, text: string): Promise<{ added: number; dup: number; blank: number }> {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim());
  const want = lines.filter(Boolean);
  const blank = lines.length - want.length;
  const uniq = [...new Set(want)];
  const marks = uniq.map(() => "?").join(",");
  const hit = await ctx.db.prepare(`SELECT secret FROM cards WHERE goods_id = ? AND secret IN (${marks})`).bind(gid, ...uniq).all<{ secret: string }>();
  const has = new Set(hit.results.map((x) => x.secret));
  const freshList = uniq.filter((s) => !has.has(s)).slice(0, 2000);
  const ins = ctx.db.prepare("INSERT INTO cards (goods_id, secret, created_at) VALUES (?, ?, ?)");
  for (let i = 0; i < freshList.length; i += 100) {
    await ctx.db.batch(freshList.slice(i, i + 100).map((s) => ins.bind(gid, s, ctx.now)));
  }
  await report(ctx, `[卡密入库] 商品 ${gid} 新增 ${freshList.length} 枚`, "cards.import");
  return { added: freshList.length, dup: uniq.length - freshList.length, blank };
}

/** 导出未使用的卡密为 txt 文档（Telegram 侧发文件，不落盘）。 */
export async function pourOut(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const g = await one(ctx.db, gid);
  const rows = await ctx.db.prepare("SELECT secret FROM cards WHERE goods_id = ? AND order_id IS NULL ORDER BY id ASC").bind(gid).all<{ secret: string }>();
  if (!rows.results.length) {
    await rewrite(ctx, uid, "没有可导出的未使用卡密。", [line(tap("⬅️ 返回", `m.cards.${gid}`))]);
    return;
  }
  const body = rows.results.map((r) => r.secret).join("\n");
  const fd = new FormData();
  fd.append("chat_id", String(uid));
  fd.append("caption", `${g?.title ?? gid} 未使用 ${rows.results.length} 枚`);
  fd.append("document", new Blob([body], { type: "text/plain" }), `goods_${gid}_unused_${new Date(ctx.now * 1000).toISOString().slice(0, 10)}.txt`);
  const ok = await ctx.bot.send(uid, "sendDocument", fd);
  await rewrite(ctx, uid, ok ? `已导出 ${rows.results.length} 枚未使用卡密。` : "导出失败，文件发送被拒。", [line(tap("⬅️ 返回", `m.cards.${gid}.new.1`))]);
}

export async function clearUnused(ctx: Ctx, uid: number, gid: number): Promise<void> {
  await arm(ctx, uid, `clearc.${gid}`, String(gid));
  await rewrite(ctx, uid, `确认清空商品 ${gid} 的全部未使用卡密？已发放的不动。\n\n这一步不能撤销。`, [
    line(tap("✅ 确认清空", `m.cards.cleared.${gid}`), tap("↩️ 取消", `m.cards.${gid}.new.1`)),
  ]);
}

export async function clearUnusedGo(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const armed = await takeArm(ctx, uid, `clearc.${gid}`);
  await clearArm(ctx, uid, `clearc.${gid}`);
  if (!armed) {
    await rewrite(ctx, uid, "确认已过期，请重新点。", [line(tap("⬅️ 返回", `m.cards.${gid}.new.1`))]);
    return;
  }
  const r = await ctx.db.prepare("DELETE FROM cards WHERE goods_id = ? AND order_id IS NULL RETURNING id").bind(gid).all<{ id: number }>();
  await report(ctx, `[卡密清空] 商品 ${gid} 删除未使用 ${r.results.length} 枚（操作者 ${uid}）`, "cards.clear");
  await page(ctx, uid, gid);
}

/** 去重：同一个 secret 只保留最小 id。 */
export async function dedupe(ctx: Ctx, uid: number, gid: number): Promise<void> {
  const dup = await ctx.db
    .prepare("SELECT secret, MIN(id) AS keep FROM cards WHERE goods_id = ? GROUP BY secret HAVING COUNT(*) > 1")
    .bind(gid)
    .all<{ secret: string; keep: number }>();
  let gone = 0;
  for (const d of dup.results) {
    const r = await ctx.db.prepare("DELETE FROM cards WHERE goods_id = ? AND secret = ? AND id <> ? AND order_id IS NULL RETURNING id").bind(gid, d.secret, d.keep).all<{ id: number }>();
    gone += r.results.length;
  }
  await report(ctx, `[卡密去重] 商品 ${gid} 去掉重复 ${gone} 枚`, "cards.dedupe");
  await page(ctx, uid, gid);
}

/** 删单张：先让站长贴编号，避免把整页 10 条按钮塞满屏幕。 */
define({
  id: "cards.kill",
  title: "🗑 删除指定卡密",
  steps: [{ k: "seq", ask: "把要删的卡密编号发给我（空格或逗号分隔），只删未使用的。", kind: "seq" }],
  async done(ctx, uid, got, arg) {
    const ids = got.seq.split(/\s+/).map((s) => pnum(s, 0)).filter(Boolean);
    let gone = 0;
    for (const id of ids) {
      const r = await ctx.db.prepare("DELETE FROM cards WHERE id = ? AND goods_id = ? AND order_id IS NULL RETURNING id").bind(id, pnum(arg)).first<{ id: number }>();
      if (r) gone++;
    }
    await report(ctx, `[卡密删除] 商品 ${arg} 删除 ${gone}/${ids.length} 枚`, "cards.delete");
    return `已删除 ${gone} 枚（跳过 ${ids.length - gone} 个不存在或已发放的编号）。`;
  },
});

export function pickDelete(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "cards.kill", String(gid));
}

export function importFlow(ctx: Ctx, uid: number, gid: number): Promise<boolean> {
  return start(ctx, uid, "cards.paste", String(gid));
}
