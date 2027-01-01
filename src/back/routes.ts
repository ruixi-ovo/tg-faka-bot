/**
 * 后台路由。
 *
 * 唯一的 m.* 分发点。三条固定动作先做：身份、限流、向导优先。
 * 路径段用点分隔并按「动词在前、id 在后」排列，这样同一族动作能共用一个 case，
 * 也方便把没有匹配到的旧按钮（改版前发出去的消息）落到低成本的兜底页。
 */
import type { Ctx } from "../model.ts";
import { line, rewrite, tap } from "../kernel/telegram.ts";
import { allow } from "../kernel/persist.ts";
import { isBoss } from "../kernel/runtime.ts";
import * as goods from "./goods.ts";
import * as orders from "./orders.ts";
import * as channels from "./channels.ts";
import * as content from "./content.ts";
import * as stock from "./stock.ts";
import * as vouchers from "./vouchers.ts";
import * as lottery from "./lottery.ts";
import * as quota from "./quota.ts";
import * as tools from "./tools.ts";
import { abort, pending, press } from "./flow.ts";
import { menu } from "./kit.ts";

const CARDS_ACT = ["in", "ex", "cu", "cleared", "dd", "pick"];
const VCH_ACT = ["mint", "in", "ex", "halt", "kill", "batch"];

export async function handle(ctx: Ctx, uid: number, data: string): Promise<unknown> {
  if (!(await isBoss(ctx, uid))) {
    await rewrite(ctx, uid, "这里没有你能用的东西。", [line(tap("🏪 首页", "f.home"))]).catch(() => {});
    return;
  }
  if (!(await allow(ctx.db, "admin", uid, 150, 60))) {
    await rewrite(ctx, uid, "点得太快了，休息一下。", [line(tap("🏠 控制台", "m.menu"))]);
    return;
  }
  const p = data.split(".");
  const n = (i: number) => Number.parseInt(p[i] ?? "", 10) || 0;
  switch (p[1]) {
    case "menu":
      return menu(ctx, uid);
    case "wiz":
      if (p[2] === "val") return press(ctx, uid, n(3));
      return abort(ctx, uid);

    // ------------------------------------------------------------ 商品
    case "goods":
      return goods.list(ctx, uid, n(2) || 1);
    case "new":
      return goods.createFlow(ctx, uid);
    case "good":
      return goods.detail(ctx, uid, n(2));
    case "ed":
      return goods.edit(ctx, uid, n(2), p[3] ?? "");
    case "mode":
      return p[3] ? goods.setMode(ctx, uid, n(2), p[3]) : goods.modes(ctx, uid, n(2));
    case "pmode":
      return p[3] ? goods.setPayMode(ctx, uid, n(2), p[3]) : goods.payModes(ctx, uid, n(2));
    case "ping":
      return goods.ping(ctx, uid, n(2));
    case "up":
      return goods.moveUp(ctx, uid, n(2), -1);
    case "down":
      return goods.moveUp(ctx, uid, n(2), 1);
    case "flip":
      return goods.flipState(ctx, uid, n(2));
    case "del":
      return p[2] === "yes" ? goods.delGo(ctx, uid) : goods.delAsk(ctx, uid, n(2));
    case "sort":
      return goods.sortAsk(ctx, uid, n(2));

    // ------------------------------------------------------------ 卡密池 / 兑换码
    // 控制台的「卡密/兑换码」先回到商品列表挑一件，商品详情页里再有卡密池与兑换码入口
    case "stock":
      return goods.list(ctx, uid, n(2) || 1);
    case "cards": {
      if (CARDS_ACT.includes(p[2])) {
        const gid = n(3);
        if (p[2] === "in") return stock.importFlow(ctx, uid, gid);
        if (p[2] === "ex") return stock.pourOut(ctx, uid, gid);
        if (p[2] === "cu") return stock.clearUnused(ctx, uid, gid);
        if (p[2] === "cleared") return stock.clearUnusedGo(ctx, uid, gid);
        if (p[2] === "dd") return stock.dedupe(ctx, uid, gid);
        return stock.pickDelete(ctx, uid, gid);
      }
      return stock.page(ctx, uid, n(2), p[3] === "used" ? "used" : "new", n(4) || 1);
    }

    // ------------------------------------------------------------ 兑换码
    case "vch": {
      if (VCH_ACT.includes(p[2])) {
        const gid = n(3);
        if (p[2] === "mint") return vouchers.mintFlow(ctx, uid, gid);
        if (p[2] === "in") return vouchers.importFlow(ctx, uid, gid);
        if (p[2] === "ex") return vouchers.exportNew(ctx, uid, gid);
        if (p[2] === "halt") return vouchers.haltFlow(ctx, uid, gid);
        if (p[2] === "batch") return vouchers.batches(ctx, uid, gid);
        return vouchers.killFlow(ctx, uid, gid);
      }
      return vouchers.page(ctx, uid, n(2), (p[3] as "new" | "used" | "off" | "all") || "new", n(4) || 1);
    }
    case "vouchers":
      return vouchers.page(ctx, uid, n(2), "new", 1);

    // ------------------------------------------------------------ 群抽奖
    case "lot":
      if (p[2] === "new") return lottery.pick(ctx, uid);
      if (p[2] === "manual") return lottery.newFlow(ctx, uid);
      if (p[2] === "pick") return lottery.pickGo(ctx, uid, n(3));
      return lottery.router(ctx, uid, p[2] ?? "", n(3));

    // ------------------------------------------------------------ 订单
    case "orders":
      return orders.list(ctx, uid, { st: "all", range: "day", page: 1 });
    case "olist":
      return orders.list(ctx, uid, { st: p[2] || "all", range: p[3] || "day", page: n(4) || 1 });
    case "order":
      return orders.detail(ctx, uid, n(2), `m.olist.${p[3] ?? "all"}.${p[4] ?? "day"}.1`);
    case "opaid":
      return orders.forcePaid(ctx, uid, n(2));
    case "oresend":
      return orders.forceResend(ctx, uid, n(2));
    case "odel":
      return p[2] === "yes" ? orders.delGo(ctx, uid, n(3)) : orders.delAsk(ctx, uid, n(2));
    case "osearch":
      return orders.searchFlow(ctx, uid);
    case "oclear":
      await orders.clearSearch(ctx, uid);
      return orders.list(ctx, uid, { st: "all", range: "all", page: 1 });
    case "orange":
      return orders.rangeFlow(ctx, uid);
    case "oclose":
      return p[2] === "go" ? orders.closeOpenGo(ctx, uid) : orders.closeOpenAsk(ctx, uid);
    case "stats":
      return orders.stats(ctx, uid);

    // ------------------------------------------------------------ 支付通道
    case "pay":
      return channels.channels(ctx, uid);
    case "ch":
      return channels.oneChannel(ctx, uid, p[2] ?? "");
    case "chf":
      return channels.editField(ctx, uid, p[2] ?? "", p[3] ?? "");
    case "chup":
      return channels.swap(ctx, uid, p[2] ?? "", -1);
    case "chdn":
      return channels.swap(ctx, uid, p[2] ?? "", 1);
    case "choff":
      return channels.toggleChannel(ctx, uid, p[2] ?? "");
    case "chwrap":
      return channels.cycleWrap(ctx, uid, p[2] ?? "");
    case "chnotice":
      return channels.flipNotice(ctx, uid, p[2] ?? "");
    case "ctimeout":
      return channels.timeoutFlow(ctx, uid, p[2] ?? "");
    case "chnew":
      return channels.newFlow(ctx, uid);
    case "chperrow":
      return channels.perRowFlow(ctx, uid);
    case "chorder":
      return channels.orderFlow(ctx, uid);
    case "chdel":
      return p[2] === "go" ? channels.delChannelGo(ctx, uid, p[3] ?? "") : channels.delChannel(ctx, uid, p[2] ?? "");
    case "chdump":
      return tools.dumpProviders(ctx, uid);

    // ------------------------------------------------------------ 内容
    case "content":
      return content.content(ctx, uid);
    case "cf":
      return content.edit(ctx, uid, p[2] ?? "");
    case "peek":
      return content.peek(ctx, uid);

    // ------------------------------------------------------------ 工具
    case "tools":
      return tools.tools(ctx, uid);
    case "gcheck":
      return tools.groupCheck(ctx, uid);
    case "stuck":
      return tools.stuck(ctx, uid);
    case "fix":
      return tools.fixOrder(ctx, uid, n(2));
    case "reap":
      return tools.reapNow(ctx, uid);
    case "vacuum":
      return tools.vacuum(ctx, uid);
    case "logs": {
      if (p[2] === "trim") return tools.trimLogs(ctx, uid);
      const named = p[2] === "all" || p[2] === "error" || p[2] === "sale";
      const mode = p[2] === "error" || p[2] === "sale" ? p[2] : "all";
      const page = named ? n(3) || 1 : n(2) || 1;
      return tools.logs(ctx, uid, page, mode);
    }
    case "quota":
      return quota.page(ctx, uid);
    case "hook":
      return tools.hookInfo(ctx, uid);

    default:
      return unknown(ctx, uid, data);
  }
}

/** 旧消息里的按钮点下来会落到这里，给个能自救的出口而不是静默失败。 */
async function unknown(ctx: Ctx, uid: number, data: string): Promise<void> {
  await rewrite(ctx, uid, `这个按钮在新版本里已经不存在了（${data.slice(0, 30)}）。\n重新打开控制台就行。`, [
    line(tap("🏠 控制台", "m.menu"), tap("🏪 首页", "f.home")),
  ]);
}

/** 文本消息优先给后台向导；不在向导里才回落到前台逻辑。 */
export function waiting(ctx: Ctx, uid: number): Promise<{ id: string } | null> {
  return pending(ctx, uid);
}
