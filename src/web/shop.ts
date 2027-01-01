/**
 * 网页收银台：不注册 Telegram 也能在这站上下单付款。
 *
 * 跟机器人前台共用同一套内核（choices 选通道 → open 建单 → book 出链接 →
 * /hook/:code 回调 → ship 发货），一行支付逻辑都没有重写。唯一区别是「货送到哪」：
 * 机器人订单发私信，网页订单发到一个只有买家知道的领取页 /r/<ticket>。
 *
 * 领取页就是凭据本身，所以：
 *   · ticket 是 16 位随机码（去掉易混字符），库里唯一索引，订单号 + 领取页缺一不可
 *   · /paid/<order_no> 仍然只报状态不报货，光有订单号拿不到卡密
 *   · 页面 noindex + no-store + referrer 不带上，链接不会被搜索引擎或来源站捡走
 * 兑换码同样能在网页核销（POST /redeem/:gid）：那是站长定向发放的凭证，公开输入框唯一的代价是
 * 多一个爆破面，靠码空间 + 每 IP 双层限流按住，细节写在 redeem 上方。
 */
import type { Ctx, Good, Order, Provider } from "../model.ts";
import { LOWER_UPPER, nonce } from "../kernel/secure.ts";
import { allow, report } from "../kernel/persist.ts";
import { expireAfter, front, noticeOn, noticeSlotOf, noticeText, support } from "../kernel/prefs.ts";
import { WRAP, book, choices, money, onAir, probe } from "../trade/billing.ts";
import type { Booked } from "../trade/billing.ts";
import { one, live, stock } from "../trade/catalog.ts";
import { WEB, byTicket, close, open, overdue } from "../trade/order.ts";
import { spend } from "../trade/voucher.ts";
import { deliver } from "../trade/gateway.ts";
import { peek, ship } from "../trade/fulfill.ts";
import { body, esc, html, page } from "./ui.ts";

/** 限流按来源 IP 分桶：Cloudflare 一定带 cf-connecting-ip，本地开发退回 single bucket。 */
function ip(req: Request): string {
  return (req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local").slice(0, 45);
}

const ZH: Record<string, string> = { open: "待支付", paid: "已到账，正在发货", done: "已完成", dead: "已关闭" };

// ---------------------------------------------------------------- 货架

export async function shelf(ctx: Ctx): Promise<Response> {
  const [f, gs] = await Promise.all([front(ctx.db), live(ctx.db)]);
  const cards = gs
    .map((g) => {
      const btn = `<a class="btn" href="/buy/${g.id}">${g.pay === "code" ? "使用兑换码" : "立即购买"}</a>`;
      return `<div class="g"><div class="row"><b>${esc(g.title)}</b><span>¥${money(g.price)}</span></div>${
        g.detail ? `<p>${esc(g.detail.slice(0, 120))}</p>` : ""
      }${btn}</div>`;
    })
    .join("");
  return html(page(f.title, f.intro, undefined, cards || "<p>暂无在售商品</p>"));
}

// ---------------------------------------------------------------- 第一步：挑通道

/** 兑换码输入框：仅兑换码商品的主入口，both 商品附在支付方式下面。 */
const codeBox = (gid: number) => `<h2>有兑换码</h2>
<p>在这件商品对应的兑换码输入框里提交即可核销，大小写和横线不敏感。兑换成功后会跳到你的领取页，那条链接就是取货凭据。</p>
<form method="post" action="/redeem/${gid}">
<input type="text" name="voucher" required maxlength="40" autocomplete="off" placeholder="XXXX-XXXX-XXX">
<p><button type="submit">核销兑换码</button></p>
</form>`;

export async function form(ctx: Ctx, gid: number): Promise<Response> {
  const g = await one(ctx.db, gid);
  if (!g || g.state !== "live") return html(page("商品已下架", "这件商品现在买不到了，回首页看看别的。"), 404);
  if (g.pay === "code") return html(page(`兑换「${g.title}」`, "这件商品只用兑换码发放，不走付款。", undefined, codeBox(g.id)));
  const left = await stock(ctx.db, g);
  if (left === 0) return html(page("暂时缺货", `「${g.title}」的卡密刚好发完，管理员正在补货，稍后再来。`));
  const list = await choices(ctx, g);
  if (!list.length)
    return html(page("暂不可购买", g.pay === "both" ? "支付通道暂时都不可用；如果你有兑换码，仍然可以直接核销。" : "支付通道暂时都不可用，请稍后再试或联系在线客服。", undefined, g.pay === "both" ? codeBox(g.id) : ""));

  const opts = list
    .map((p, i) => `<label class="opt"><input type="radio" name="code" value="${esc(p.code)}"${i ? "" : " required checked"}><span>${esc(p.label)}</span><b>¥${money(g.price)}</b></label>`)
    .join("");
  const extra = `<p>选一种支付方式，下一步会先让你看这条通道的付款须知。</p>
<form method="post" action="/buy/${g.id}">
${opts}
<p><button type="submit">下一步 · ¥${money(g.price)}</button></p>
</form>
<p>${left === null ? "" : `卡密库存剩余 ${left} 件，售完即止。`}</p>
${g.pay === "both" ? codeBox(g.id) : ""}
<a class="btn sec" href="/shop">↩️ 换个商品</a>`;
  return html(page(g.title, `应付 ¥${money(g.price)}，选一种支付方式。`, undefined, extra));
}

/** 通道可用性在这里再判一次：表单是客户端提交的，不能信它列得出来。 */
async function pickable(ctx: Ctx, gid: number, code: string): Promise<{ g: Good; p: Provider } | null> {
  const g = await one(ctx.db, gid);
  if (!g || g.state !== "live" || g.pay === "code") return null;
  const p = (await choices(ctx, g)).find((x) => x.code === code);
  if (!p) return null;
  if ((await stock(ctx.db, g)) === 0) return null;
  return { g, p };
}

// ---------------------------------------------------------------- 第二步：付款须知

export async function noteStep(ctx: Ctx, req: Request, gid: number): Promise<Response> {
  const form0 = await body(req);
  const code = String(form0.code ?? "");
  const got = await pickable(ctx, gid, code);
  if (!got) return html(page("支付方式已失效", "这件商品或这条支付通道现在不可用，回页面重新选择。"));
  const { g, p } = got;
  if (!(await noticeOn(ctx.db, p.code))) return place(ctx, req, gid, p.code);
  const text = await noticeText(ctx.db, noticeSlotOf(p.code, p.kind));
  const extra = `<div class="notice">${esc(text)}</div>
<form method="post" action="/buy/${g.id}/pay">
<input type="hidden" name="code" value="${esc(p.code)}">
<label class="opt"><input type="checkbox" name="agree" value="1" required><span>我已阅读并理解上面的付款须知</span></label>
<p><button type="submit">确认 · 生成付款链接</button></p>
</form>
<a class="btn sec" href="/buy/${g.id}">↩️ 换个支付方式</a>`;
  return html(page(`结算「${g.title}」`, `应付 ¥${money(g.price)}｜支付方式 ${p.label}`, undefined, extra));
}

// ---------------------------------------------------------------- 第三步：建单出链接

export async function place(ctx: Ctx, req: Request, gid: number, forced = ""): Promise<Response> {
  const raw = forced ? { code: forced } : await body(req);
  const code = String(raw.code ?? "");
  if (!(await allow(ctx.db, "webbuy", ip(req), 10, 60))) return html(page("下单太频繁", "稍等一分钟再试。"), 429);
  const got = await pickable(ctx, gid, code);
  if (!got) return html(page("下单失败", "商品或支付方式已失效，请重新选择。"));
  const { g, p } = got;

  const ticket = nonce(16, LOWER_UPPER);
  const order = await open(ctx, WEB, g, p.code, "web", ticket);
  if (!order) return html(page("下单失败", "创建订单失败，请稍后重试。"));

  let linked: Booked;
  try {
    linked = await book(ctx, order, g, p, `${ctx.base}/r/${ticket}`);
  } catch (e) {
    await close(ctx.db, order.id, WEB);
    await report(ctx, `[网页下单失败] 订单 ${order.order_no} 组装支付链接出错：${(e as Error).message}`, "web.build_failed");
    return html(page("支付链接生成失败", "管理员已经收到提醒，请稍后重试或联系在线客服。"), 502);
  }

  const mins = Math.max(1, Math.round((await expireAfter(ctx, p.code)) / 60));
  const get = `${ctx.base}/r/${ticket}`;
  const qr = p.slug_mode === WRAP.qr && linked.key ? { key: linked.key, target: linked.url } : undefined;
  const extra = `<a class="btn" href="${esc(linked.short)}">🔗 打开付款页面</a>
<h2>付款完成后的领取页</h2>
<p>付款后浏览器会自动跳回这里。请先把下面的链接收藏或抄下来，页面一旦关掉就只能凭它领取。</p>
<div class="code">${esc(get)}</div>
<p>订单号：<b>${esc(order.order_no)}</b></p>
<a class="btn sec" href="/r/${esc(ticket)}">📦 我已经付好了</a>`;
  return html(page("订单已生成", `${g.title}｜¥${money(g.price)}｜${p.label}\n有效期 ${mins} 分钟`, qr, extra));
}

// ---------------------------------------------------------------- 兑换码核销

/**
 * 网页核销兑换码，然后 303 跳到领取页。
 *
 * 公开输入框只多了一个「爆破面」，靠两层挡：码本身是 11 位 32 字符集（约 3.4e16 空间），
 * 加上每个 IP 8 次/分钟且每小时 30 次，机器枚举期望上要等到宇宙热寂；
 * 唯一会泄的是「这枚码有效但属于别的商品」——等于替人验证盗来的码，这句在网页上合并成「无效」。
 */
export async function redeem(ctx: Ctx, req: Request, gid: number): Promise<Response> {
  const who = ip(req);
  if (!(await allow(ctx.db, "webredeem", who, 30, 3600))) return html(page("今天试得太多了", "请一小时后再来，或联系在线客服。"), 429);
  const g = await one(ctx.db, gid);
  if (!g || g.state !== "live") return html(page("商品已下架", "这件商品现在兑换不了了，回首页看看别的。"), 404);
  if (g.pay === "pay") return html(page("不接受兑换码", `「${g.title}」不接受兑换码，请直接付款购买。`));

  const ticket = nonce(16, LOWER_UPPER);
  const res = await spend(ctx, WEB, gid, String((await body(req)).voucher ?? ""), ticket, `w.${who}`);
  if (!res.ok) {
    const why = res.why?.includes("其它商品") ? "兑换码无效，请核对后重试。" : res.why ?? "兑换失败，请稍后重试。";
    await ctx.db.prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)").bind("web.redeem_fail", `网页兑换未通过（商品 ${gid}）：${why}`.slice(0, 300), ctx.now).run().catch(() => {});
    return html(page("兑换没有成功", `${why}\n如果确认这枚码没问题，把码和商品名发给在线客服核对。`));
  }
  return Response.redirect(`${ctx.base}/r/${ticket}`, 303);
}

// ---------------------------------------------------------------- 领取页

/** 网页版的「重新核对」：逻辑与机器人前台 f.ck 一致，只是结果写进页面而不是私信。 */
async function recheck(ctx: Ctx, o: Order): Promise<string> {
  if (o.state === "paid") {
    const res = await ship(ctx, o, await one(ctx.db, o.goods_id));
    return res.ok ? "已补发成功，下面就是你的领取内容。" : `款项已到账，但发货还没完成：${res.reason ?? ""}\n管理员已收到提醒，请稍后再刷新。`;
  }
  if (await overdue(ctx, o)) {
    await close(ctx.db, o.id, WEB);
    return "这笔订单已超过支付时限并关闭。如果确实付过款，把订单号发给在线客服。";
  }
  const p = (await onAir(ctx.db)).find((x) => x.code === o.provider);
  if (p && (await probe(ctx, p, o.order_no))) {
    await deliver(ctx, p, o);
    return "已确认到账。";
  }
  return "还没有查到这笔款项到账。USDT 请确认已上链且金额足够，人民币请确认按页面金额一次付清，1–3 分钟后再刷新。";
}

/** 发货内容从库里回读：卡密池看占用的那张，固定卡密看商品，拉群看邀请链接状态。 */
async function parcel(ctx: Ctx, o: Order, g: Good | null): Promise<string> {
  if (!g) return "<p>这件商品的配置暂时找不到了，请联系在线客服报订单号。</p>";
  if (g.mode === "group") {
    const inv = await ctx.db
      .prepare("SELECT link, expires_at, dead FROM invites WHERE order_id = ? ORDER BY id DESC LIMIT 1")
      .bind(o.id)
      .first<{ link: string; expires_at: number; dead: number }>();
    if (!inv) return "<p>入群链接生成中，请稍后刷新本页。</p>";
    if (o.state === "done") return "<p>✅ 已确认你加入群组，本单完成。</p>";
    if (inv.dead) return "<p>这条入群链接已作废（已用过或已过期）。如果还没进群，请联系在线客服报订单号补发。</p>";
    return `<p>下面是一次性入群链接，只能进一个人，过期或进群后立即作废：</p><div class="code">${esc(inv.link)}</div>
<p>进群后本页会自动变成「已完成」。如果长时间没变化，说明机器人没收到入群事件，请联系客服。</p>`;
  }
  const secret = g.mode === "fixed_card" ? (g.fixed_card || "").trim() : await peek(ctx, o.id);
  if (!secret) return "<p>款项已确认，卡密还在准备中，请稍后刷新本页或联系在线客服。</p>";
  return `<h2>你的卡密</h2><div class="code">${esc(secret)}</div><p>请立刻保存到别处（备忘录/邮箱）。这个页面能反复打开，但链接等于卡密，别转发给别人。</p>`;
}

export async function receipt(ctx: Ctx, req: Request, ticket: string): Promise<Response> {
  if (!(await allow(ctx.db, "webget", ip(req), 120, 60))) return html(page("访问太频繁", "请稍后再刷新。"), 429);
  const o0 = await byTicket(ctx.db, ticket);
  if (!o0) return html(page("链接无效", "这个领取链接不存在，或者订单记录已被清理。\n请回到付款页面，或向在线客服报订单号。"), 404);

  let tip = "";
  const want = new URL(req.url).searchParams.has("ck");
  if (want) {
    if (o0.state === "open" && !(await allow(ctx.db, "webck", ticket, 10, 60))) return html(page("核对太频繁", "等一分钟再点。"), 429);
    if (o0.state === "open" || o0.state === "paid") {
      tip = await recheck(ctx, o0);
      await ctx.db.prepare("INSERT INTO logs (kind, body, created_at) VALUES (?, ?, ?)").bind("web.recheck", `领取页核对 ${o0.order_no}：${tip}`.slice(0, 300), ctx.now).run().catch(() => {});
    }
  }
  const o = (want && (await byTicket(ctx.db, ticket))) || o0;
  const g = await one(ctx.db, o.goods_id);
  const help = await support(ctx.db);

  const head = tip ? `<div class="notice">${esc(tip)}</div>` : "";
  if (o.state === "done") return html(page("订单已完成", `${g?.title ?? "商品"}｜¥${money(o.amount)}｜单号 ${o.order_no}\n${ZH.done}`, undefined, `${head}${await parcel(ctx, o, g)}`));
  if (o.state === "paid") return html(page(o.origin === "code" ? "兑换码已核销" : "已收到付款", `${g?.title ?? "商品"}｜单号 ${o.order_no}\n发货还在处理，一般几秒钟。`, undefined, `${head}<p><a class="btn" href="/r/${esc(ticket)}?ck=1">🔄 刷新发货状态</a></p>${await parcel(ctx, o, g)}`));
  if (o.state === "dead") return html(page("订单已关闭", `单号 ${o.order_no}\n超过支付时限或已被关闭，需要重新下单。`, undefined, `${head}<a class="btn" href="/buy/${o.goods_id}">🛍️ 重新下单</a>`));

  // 待支付：把原来的付款链接还给买家，别让关页面等于丢单（slugs 没有自增 id，按创建时间取最新）
  const slug = await ctx.db.prepare("SELECT key FROM slugs WHERE order_no = ? ORDER BY created_at DESC LIMIT 1").bind(o.order_no).first<{ key: string }>();
  const mins = Math.max(0, Math.ceil(((await expireAfter(ctx, o.provider)) - (ctx.now - o.created_at)) / 60));
  const extra = `${head}${slug ? `<a class="btn" href="/go/${esc(slug.key)}">🔗 继续付款</a>` : `<a class="btn" href="/buy/${o.goods_id}">🔗 重新生成付款链接</a>`}
<a class="btn sec" href="/r/${esc(ticket)}?ck=1">🔄 我已付款，核对一下</a>
<p>${help ? `在线客服：${esc(help)}\n` : ""}付款后如果页面没有自动跳回来，重新打开本页即可领取。</p>`;
  return html(page("等待付款", `${g?.title ?? "商品"}｜¥${money(o.amount)}｜单号 ${o.order_no}\n剩余有效期约 ${mins} 分钟，请一次付清不要分笔。`, undefined, extra));
}
