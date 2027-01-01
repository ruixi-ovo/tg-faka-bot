/**
 * HTTP 层。
 *
 * 对外路由表：
 *   POST /hook/tg          Telegram 更新（自定义头校验）
 *   POST /hook/:code       支付回调，:code 就是 providers.code，一条通道一个地址
 *   GET  /go/:key          下单短链：302 跳转或二维码页
 *   GET  /qr.png?s=:key    二维码图片（只认自己签发过的短链 key）
 *   GET  /paid/:order_no   机器人订单的付款返回页：只报状态，货在 Telegram 里
 *   GET  /shop             网页货架：不注册 Telegram 也能看货
 *   GET  /buy/:gid         网页下单 · 选通道
 *   POST /buy/:gid         网页下单 · 付款须知
 *   POST /buy/:gid/pay     网页下单 · 建单并给出付款链接
 *   POST /redeem/:gid      网页兑换码核销，成功 303 跳领取页
 *   GET  /r/:ticket        网页订单领取页（?ck=1 = 主动查单核对）
 *   GET  /healthz          存活检查
 *
 * 免费档限制：单次调用 10ms CPU、50 个子请求。原则是
 * 「能少算就少算，重活单独一个 URL」，二维码永远不在下单请求里生成。
 */
import type { Ctx, TgUpdate } from "../model.ts";
import { png } from "../kernel/matrix.ts";
import { hop } from "../trade/billing.ts";
import { byNo } from "../trade/order.ts";
import { coin, notify } from "../trade/gateway.ts";
import { update } from "./tg.ts";
import * as shop from "./shop.ts";
import { body, html, page, text } from "./ui.ts";

async function dispatch(req: Request, ctx: Ctx): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const seg = path.split("/").filter(Boolean);

  if (req.method === "POST" && path === "/hook/tg") {
    const secret = ctx.env.WEBHOOK_SECRET ?? "";
    // 没配 WEBHOOK_SECRET 时直接关门：否则「忘了设密钥」等于任何人都能伪造消息进来
    if (!secret) return text("webhook secret not configured", 503);
    if ((req.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "") !== secret) return text("forbidden", 403);
    const upd = (await req.json().catch(() => null)) as TgUpdate | null;
    if (!upd) return text("bad");
    await update(ctx, upd);
    return text("ok");
  }

  if (req.method === "POST" && seg[0] === "hook" && seg[1]) {
    const code = seg[1];
    const p = await ctx.db.prepare("SELECT kind FROM providers WHERE code = ?").bind(code).first<{ kind: string }>();
    if (!p) return text("unknown channel", 404);
    const raw = await body(req);
    const r = p.kind === "usdt" ? await coin(ctx, code, raw) : await notify(ctx, code, raw);
    return text(r.body, r.status);
  }

  if (req.method === "GET" && seg[0] === "go" && seg[1]) {
    const h = await hop(ctx.db, seg[1]);
    if (!h) return html(page("链接已失效", "这个付款链接不存在或已经过期，回到机器人重新下单。"), 404);
    if (h.mode === 2) return html(page("扫码付款", "长按二维码保存图片，或用钱包扫码。", { key: seg[1], target: h.target }));
    return Response.redirect(h.target, 302);
  }

  if (req.method === "GET" && path === "/qr.png") {
    const key = url.searchParams.get("s") ?? "";
    const h = key ? await hop(ctx.db, key) : null;
    // 只渲染自己签发过的链接，避免这个端点被当成免费二维码生成器
    if (!h) return text("not found", 404);
    if (h.target.length > 1400) return text("too long", 413);
    const buf = await png(h.target, { dot: 7, margin: 3, ecl: "M" });
    return new Response(buf as unknown as BodyInit, { headers: { "content-type": "image/png", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" } });
  }

  if (req.method === "GET" && seg[0] === "paid" && seg[1]) {
    const o = await byNo(ctx.db, seg[1]);
    const g = o ? await ctx.db.prepare("SELECT title FROM goods WHERE id = ?").bind(o.goods_id).first<{ title: string }>() : null;
    // 网页订单的货只出现在领取页，这里刻意不复述 ticket：光凭订单号能拿到卡密就等于没有领取页
    const web = !!o && o.uid === 0;
    const word = !o
      ? "订单不存在或已过期"
      : o.state === "done"
        ? web
          ? "订单已完成，发货内容已发到买家领取页（链接就是凭据，丢了请联系客服）"
          : "订单已完成，请回到 Telegram 机器人查看发货内容"
        : o.state === "paid"
          ? "已收到付款，正在发货"
          : o.state === "open"
            ? "还没有检测到这笔付款"
            : "这笔订单已关闭";
    return html(page("付款结果", `${word}${g ? `（${g.title}）` : ""}\n单号 ${seg[1]}`));
  }

  if (req.method === "GET" && (path === "/" || path === "/shop")) return shop.shelf(ctx);

  if (seg[0] === "buy" && seg[1]) {
    const gid = Number.parseInt(seg[1], 10) || 0;
    if (!gid) return text("not found", 404);
    if (req.method === "GET" && seg.length === 2) return shop.form(ctx, gid);
    if (req.method === "POST" && seg.length === 2) return shop.noteStep(ctx, req, gid);
    if (req.method === "POST" && seg.length === 3 && seg[2] === "pay") return shop.place(ctx, req, gid);
    return text("not found", 404);
  }

  if (req.method === "POST" && seg[0] === "redeem" && seg[1]) {
    const gid = Number.parseInt(seg[1], 10) || 0;
    if (gid) return shop.redeem(ctx, req, gid);
    return text("not found", 404);
  }

  if (req.method === "GET" && seg[0] === "r" && seg[1] && seg.length === 2) return shop.receipt(ctx, req, seg[1]);

  if (req.method === "GET" && path === "/healthz") {
    const n = (await ctx.db.prepare("SELECT COUNT(*) AS n FROM goods").first<{ n: number }>())?.n ?? 0;
    return text(JSON.stringify({ ok: true, goods: n, at: ctx.now }));
  }

  return text("not found", 404);
}

/** HEAD 跟 GET 走同一套只读路由（curl -I、预取器、探活脚本都会用），响应只剥掉正文。 */
export async function route(req: Request, ctx: Ctx): Promise<Response> {
  const res = await dispatch(req.method === "HEAD" ? new Request(req, { method: "GET" }) : req, ctx);
  if (req.method !== "HEAD") return res;
  return new Response(null, { status: res.status, headers: res.headers });
}
