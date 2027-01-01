/**
 * 二维码位矩阵 → PNG 字节。
 *
 * qrcode-generator 只负责输出布尔矩阵，PNG 的 chunk、CRC 和扫描线在这里生成，
 * 压缩交给 Workers 内置的 CompressionStream，不增加运行时依赖；说明文字通过 Telegram 图片 caption 发送。
 *
 * 为什么单独走 GET /qr.png 而不是在 webhook 里现算：
 *   免费额度单次调用只有 10ms CPU，实测一次 QR 生成 2–3.5ms；
 *   把它拆成独立端点后，webhook 调用不参与编码，且 PNG 可被 CDN 缓存复用。
 */
import qrcode from "qrcode-generator";

export type Ecl = "L" | "M" | "Q" | "H";

export interface RenderOpts {
  dot?: number;
  margin?: number;
  ecl?: Ecl;
}

export function bits(text: string, ecl: Ecl = "M"): boolean[][] {
  const qr = qrcode(0, ecl); // 0 = 自动选版本
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const grid: boolean[][] = [];
  for (let r = 0; r < n; r++) {
    const line: boolean[] = [];
    for (let c = 0; c < n; c++) line.push(qr.isDark(r, c));
    grid.push(line);
  }
  return grid;
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function block(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** 8bit 灰度 PNG：比 RGBA 少 4 倍字节，扫描线也更短，CPU 更省。 */
export async function png(text: string, opts: RenderOpts = {}): Promise<Uint8Array> {
  const dot = Math.max(1, Math.min(16, opts.dot ?? 8));
  const margin = Math.max(4, opts.margin ?? 4); // QR 规范要求静区 ≥4 模块
  const grid = bits(text, opts.ecl ?? "M");
  const n = grid.length;
  const side = (n + margin * 2) * dot;

  const stride = side + 1;
  const raw = new Uint8Array(stride * side);
  for (let y = 0; y < side; y++) {
    raw[y * stride] = 0; // filter type: None
    const row = Math.floor(y / dot) - margin;
    const head = y * stride + 1;
    const rowOk = row >= 0 && row < n;
    for (let x = 0; x < side; x++) {
      const col = Math.floor(x / dot) - margin;
      const dark = rowOk && col >= 0 && col < n && grid[row][col];
      raw[head + x] = dark ? 0 : 255;
    }
  }

  // "deflate" 出来就是 zlib 封装，正是 IDAT 需要的；"deflate-raw" 反而不对
  const zs = new CompressionStream("deflate");
  const w = zs.writable.getWriter();
  w.write(raw as unknown as ArrayBuffer);
  w.close();
  const idat = new Uint8Array(await new Response(zs.readable).arrayBuffer());

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, side);
  iv.setUint32(4, side);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const pieces = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), block("IHDR", ihdr), block("IDAT", idat), block("IEND", new Uint8Array(0))];
  const buf = new Uint8Array(pieces.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    buf.set(p, at);
    at += p.length;
  }
  return buf;
}

/** 终端预览，只用于单测排错。 */
export function preview(text: string, ecl: Ecl = "M"): string {
  return bits(text, ecl).map((r) => r.map((d) => (d ? "##" : "  ")).join("")).join("\n");
}
