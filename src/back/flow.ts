/**
 * 后台文本向导。
 *
 * 每个输入步骤都走同一套状态机，避免同一套校验和会话处理散落在多个分支里。
 * 子模块只声明「要问几步、每步收什么」，收值/校验/回显/取消由本文件统一做。
 * 状态落在 sessions，15 分钟自动过期。
 */
import type { Ctx } from "../model.ts";
import { grid, line, rewrite, tap } from "../kernel/telegram.ts";
import { sessDrop, sessGet, sessSet } from "../kernel/persist.ts";
import { menu } from "./kit.ts";

const KEY = "wiz";

export type Kind = "text" | "num" | "money" | "multi" | "cover" | "seq" | "code";

/** 一个可点选项：text 是按钮上显示的字，val 是按下后等价于打进来的文本。 */
export interface Cell {
  text: string;
  val: string;
}

export interface Step {
  k: string;
  ask: string;
  kind?: Kind;
  /** 允许留空（发「跳过」或直接留空），落库为空串 */
  opt?: boolean;
  /** 留空在这一步等于什么，只影响回执那句人话；默认「保持原样」 */
  blank?: string;
  /**
   * 这一步可以直接点，不必打字。返回空数组就退回纯文本输入。
   * 打字路径一直保留：商品上百件时按钮只覆盖前几件，剩下的还得靠编号。
   */
  choices?: (ctx: Ctx) => Promise<Cell[]>;
}

export interface Got {
  [k: string]: string;
}

export interface Flow {
  id: string;
  title: string;
  steps: Step[];
  /** 返回一段要展示给站长的文本；返回空串表示由 done 自己负责后续渲染 */
  done: (ctx: Ctx, uid: number, got: Got, arg: string) => Promise<string | void>;
}

const FLOWS: Record<string, Flow> = {};

export function define(f: Flow): void {
  FLOWS[f.id] = f;
}

interface Plan {
  id: string;
  arg: string;
  i: number;
  got: Got;
  /** 第一步的提问文案覆盖（同一个 flow 复用于不同字段时用） */
  ask?: string;
  /** 当前这一步按钮对应的值，按序号索引（见 ask 里的说明） */
  vals?: string[];
  /** 站长按了「我自己写」：这一步撤掉候选，改成纯打字 */
  free?: boolean;
}

export async function start(ctx: Ctx, uid: number, id: string, arg = "", firstAsk?: string, filled?: Got): Promise<boolean> {
  const f = FLOWS[id];
  if (!f) return false;
  // 已经从别处拿到答案的步骤不再问：站长在群里发 /抽奖 时群 ID 是现成的，点群名建场时也是
  let i = f.steps.findIndex((s) => !(s.k in (filled ?? {})));
  if (i < 0) i = f.steps.length - 1;
  await ask(ctx, uid, f, { id, arg, i, got: filled ?? {}, ask: firstAsk });
  return true;
}

/** 候选按钮末尾统一挂的出口：常用值不在列表里（4 份、30 人、自定义关键词）就从这里走。 */
const FREE_CELL: Cell = { text: "✍️ 我自己写", val: "" };

/** 问一步。顺手把这一步的候选值写进会话，按钮因此只需要带一个序号。 */
async function ask(ctx: Ctx, uid: number, f: Flow, plan: Plan, hint?: string): Promise<void> {
  const s = f.steps[plan.i];
  const cells = s.choices && !plan.free ? (await s.choices(ctx)).slice(0, 9).concat(FREE_CELL) : [];
  await sessSet(ctx.db, uid, KEY, { ...plan, vals: cells.map((c) => c.val) } satisfies Plan);
  const tail = f.steps.length > 1
    ? `\n\n（第 ${plan.i + 1}/${f.steps.length} 步，随时发 /cancel 放弃）`
    : "\n\n（发 /cancel 放弃）";
  const skip = plan.free ? "\n\n把内容直接打字发我。"
    : !cells.length ? (s.opt ? "\n\n不想改可以发「跳过」。" : "")
    : s.opt ? "\n\n不想填就点对应的「不设 / 跳过」；要自己定就点「✍️ 我自己写」，也可以直接打字。"
    : "\n\n点一个就行；要自己定点「✍️ 我自己写」，也可以直接打字。";
  const rows = grid(cells.map((c, n) => tap(c.text, `m.wiz.val.${n}`)), 3);
  rows.push(line(tap(cells.length ? "✖ 算了，取消" : "✖ 取消输入", "m.wiz.abort")));
  await rewrite(
    ctx,
    uid,
    `${hint ? `⚠️ ${hint}\n\n` : ""}${f.title}\n\n${plan.ask || s.ask}${skip}${tail}`,
    rows,
  );
}

/** 校验并归一化；返回 null 表示不合格，调用方重新提问。 */
function cast(step: Step, raw: string): string | null {
  if (step.opt && /^(跳过|skip|无|-)$/i.test(raw.trim())) return "";
  const kind = step.kind;
  const v = raw.trim();
  switch (kind) {
    case "num":
      return /^\d{1,9}$/.test(v) ? v : null;
    case "money": {
      if (!/^\d{1,8}(\.\d{1,2})?$/.test(v)) return null;
      const n = Number(v);
      return n > 0 ? String(n) : null;
    }
    case "seq":
      return v ? v.replace(/[\s，,、;；]+/g, " ").replace(/#/g, "") : null;
    case "code":
      return v.length >= 3 && v.length <= 64 ? v.toUpperCase() : null;
    case "multi":
      return v ? v.slice(0, 4000) : null;
    case "cover":
      return v ? v.slice(0, 512) : null;
    default:
      return v ? v.slice(0, 200) : null;
  }
}

export async function pending(ctx: Ctx, uid: number): Promise<Plan | null> {
  return sessGet<Plan>(ctx.db, uid, KEY);
}

/** 文本输入入口，返回 true = 这条消息已被向导消费。known 让按钮路径省一次读库。 */
export async function feed(ctx: Ctx, uid: number, raw: string, known?: Plan): Promise<boolean> {
  const plan = known ?? (await pending(ctx, uid));
  if (!plan) return false;
  const f = FLOWS[plan.id];
  if (!f) {
    await sessDrop(ctx.db, uid, KEY);
    return false;
  }
  const step = f.steps[plan.i];
  const skip = /^(跳过|skip|无|-)$/i.test(raw.trim());
  // 必填步骤不接受「跳过」，否则会把这两个字当成值存进库
  if (skip && !step.opt) {
    await ask(ctx, uid, f, plan, badHint(step));
    return true;
  }
  const val = cast(step, raw);
  if (val === null) {
    await ask(ctx, uid, f, plan, badHint(step));
    return true;
  }
  const got = { ...plan.got, [step.k]: val };
  if (plan.i + 1 < f.steps.length) {
    // ask 只在第一步当覆盖用，进下一步必须清掉，否则每步都念同一句话；free 同理，只对当前这一步生效
    await ask(ctx, uid, f, { ...plan, i: plan.i + 1, got, ask: undefined, free: undefined }, skip && step.opt ? `已按「${step.blank ?? "保持原样"}」处理` : undefined);
    return true;
  }
  await sessDrop(ctx.db, uid, KEY);
  const out = await f.done(ctx, uid, got, plan.arg);
  // done 返回 undefined 表示它自己已经渲染好了（比如直接跳到详情页）
  if (out !== undefined) await rewrite(ctx, uid, out || "已保存。", [line(tap("🏠 控制台", "m.menu"))]);
  return true;
}

/**
 * 按下了本步给出的候选按钮。
 *
 * 按钮值不塞进 callback_data：中文一多就顶到 64 字节上限，转义也是坑，
 * 所以值随会话存着（ask 里写的 vals），按钮只带序号。
 * 点错了旧按钮不静默吞掉——重问这一步，让人看见现在能点什么。
 */
export async function press(ctx: Ctx, uid: number, n: number): Promise<void> {
  const plan = await pending(ctx, uid);
  if (!plan) {
    await rewrite(ctx, uid, "这个向导已经办完或者超时了，重新点一个入口就行。", [line(tap("🏠 控制台", "m.menu"))]);
    return;
  }
  const f = FLOWS[plan.id];
  if (!f) {
    await sessDrop(ctx.db, uid, KEY);
    await rewrite(ctx, uid, "这个向导在新版本里已经不问了，重新点一个入口就行。", [line(tap("🏠 控制台", "m.menu"))]);
    return;
  }
  const v = plan.vals?.[n];
  if (v === undefined) return ask(ctx, uid, f, plan, "这是上一步留下的按钮，按屏幕上现在给的点。");
  // 空值 = 「我自己写」：撤掉这一步的候选，重问同一句，等人打字
  if (v === "") return ask(ctx, uid, f, { ...plan, free: true });
  await feed(ctx, uid, v, plan);
}

/** 图片消息：只有封面步骤会接，其它情况原样放行给前台逻辑。 */export async function photo(ctx: Ctx, uid: number, fileRef: string): Promise<boolean> {
  const plan = await pending(ctx, uid);
  if (!plan) return false;
  const f = FLOWS[plan.id];
  const step = f?.steps[plan.i];
  if (!f || step?.kind !== "cover") return false;
  return feed(ctx, uid, fileRef);
}

function badHint(step: Step): string {
  switch (step.kind) {
    case "money":
      return "金额要写成 9.9 或 99 这样，最多两位小数，且必须大于 0。";
    case "num":
      return "这里要填一个非负整数。";
    case "seq":
      return "给我一串 id，用空格或逗号分开就行。";
    case "code":
      return "长度 3–64，只用字母数字和少量符号。";
    default:
      return "内容不能为空。";
  }
}

export async function abort(ctx: Ctx, uid: number): Promise<void> {
  await sessDrop(ctx.db, uid, KEY);
  await menu(ctx, uid);
}
