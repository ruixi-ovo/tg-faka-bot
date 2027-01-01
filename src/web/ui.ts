/**
 * 页面外壳。
 *
 * 这个 Worker 不引模板引擎也不写一行 JS，任何回显都要过 esc()；
 * 页面全是动态内容（其中领取页会出现卡密），响应统一 no-store + 禁 iframe + 不给脚本开口子。
 */
export const HDR: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export const html = (s: string, status = 200): Response => new Response(s, { status, headers: HDR });
export const text = (s: string, status = 200): Response =>
  new Response(s, { status, headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store" } });

/** 表单/JSON 两吃：支付网关两种都会发，网页表单是 urlencoded，读一次就没了别重复调。 */
export async function body(r: Request): Promise<Record<string, unknown>> {
  const t = r.headers.get("content-type") ?? "";
  if (t.includes("json")) return (await r.json().catch(() => ({}))) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  try {
    for (const [k, v] of new URLSearchParams(await r.text())) out[k] = v;
  } catch {
    /* 不是表单也不是 JSON，按空参数处理 */
  }
  return out;
}

/** 所有插值都走这里，包括写进 href 的值。 */
export function esc(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? "");
}

export function page(title: string, note: string, qr?: { key: string; target: string }, extra = ""): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
body{margin:0;padding:24px;font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#0f1115;color:#e8eaed}
.card{max-width:560px;margin:0 auto;background:#171a21;border:1px solid #262b36;border-radius:14px;padding:20px}
h1{font-size:18px;margin:0 0 8px}
h2{font-size:15px;margin:18px 0 6px;color:#9aa3b2;font-weight:600}
p{margin:0 0 12px;color:#c3c9d4;white-space:pre-wrap;word-break:break-word}
img{width:220px;height:220px;image-rendering:pixelated;background:#fff;padding:8px;border-radius:10px;display:block;margin-bottom:10px}
.g{border-top:1px solid #262b36;padding:12px 0}
.g .row{display:flex;flex-wrap:wrap;gap:6px;align-items:baseline}
.g span{color:#7bd88f;font-weight:600}
.g p{margin:2px 0 8px;font-size:13px;color:#9aa3b2}
.opt{display:flex;gap:8px;align-items:center;border:1px solid #262b36;border-radius:10px;padding:10px 12px;margin-bottom:8px}
.opt b{margin-left:auto;color:#7bd88f}
input[type=radio],input[type=checkbox]{accent-color:#2f6feb;width:17px;height:17px}
.code{font-family:ui-monospace,Consolas,monospace;background:#0d1016;border:1px dashed #384152;border-radius:10px;padding:12px;color:#fff;font-size:15px;user-select:all}
input[type=text]{width:100%;box-sizing:border-box;margin-bottom:6px;padding:11px 12px;border:1px solid #384152;border-radius:10px;background:#0d1016;color:#fff;font:15px/1.4 ui-monospace,Consolas,monospace;letter-spacing:1px}
a.btn{display:inline-block;margin:4px 8px 4px 0;padding:10px 14px;border-radius:10px;background:#2f6feb;color:#fff;text-decoration:none}
a.btn.sec{background:#232834;border:1px solid #384152}
.notice{background:#12151c;border-left:3px solid #d4a017;padding:10px 12px;border-radius:0 10px 10px 0;font-size:13px;color:#c3c9d4;white-space:pre-wrap}
button{width:100%;margin-top:6px;padding:12px;border:0;border-radius:10px;background:#2f6feb;color:#fff;font-size:15px}
</style>
<div class="card"><h1>${esc(title)}</h1><p>${esc(note)}</p>
${qr ? `<img src="/qr.png?s=${esc(qr.key)}" alt="支付二维码"><a class="btn" href="${esc(qr.target)}">手机上点这里直接付款</a>` : ""}
${extra}</div>`;
}
