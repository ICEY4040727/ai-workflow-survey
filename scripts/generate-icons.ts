import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

/**
 * Generates the minimal Tauri icon set without external tooling.
 * - 32x32.png / 128x128.png for the bundle + window icon
 * - icon.ico (PNG-compressed 32x32 entry, supported by Windows Vista+)
 *
 * Run: bun scripts/generate-icons.ts
 */

const outDir = fileURLToPath(new URL("../src-tauri/icons", import.meta.url));
mkdirSync(outDir, { recursive: true });

type RGBA = [number, number, number, number];

function insideRoundedRect(
  x: number,
  y: number,
  left: number,
  top: number,
  right: number,
  bottom: number,
  radius: number,
): boolean {
  if (x < left || x > right || y < top || y > bottom) return false;
  const cx = Math.min(Math.max(x, left + radius), right - radius);
  const cy = Math.min(Math.max(y, top + radius), bottom - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

function barColor(u: number, v: number): RGBA | null {
  const bars: { x0: number; x1: number; y0: number; color: RGBA }[] = [
    { x0: 0.24, x1: 0.36, y0: 0.3, color: [56, 189, 248, 255] },
    { x0: 0.44, x1: 0.56, y0: 0.18, color: [251, 191, 36, 255] },
    { x0: 0.64, x1: 0.76, y0: 0.36, color: [248, 250, 252, 255] },
  ];
  for (const bar of bars) {
    if (u >= bar.x0 && u <= bar.x1 && v >= bar.y0 && v <= 0.76) return bar.color;
  }
  return null;
}

function pixelAt(px: number, py: number, size: number): RGBA {
  const u = px / (size - 1);
  const v = py / (size - 1);
  if (!insideRoundedRect(u, v, 0.075, 0.075, 0.925, 0.925, 0.16)) return [0, 0, 0, 0];
  const bar = barColor(u, v);
  if (bar) return bar;
  // Deep navy vertical gradient.
  return [
    Math.round(10 + (22 - 10) * v),
    Math.round(18 + (32 - 18) * v),
    Math.round(32 + (52 - 32) * v),
    255,
  ];
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([head, typeBytes, data, crc]);
}

function encodePng(size: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixelAt(x, y, size);
      const offset = y * stride + 1 + x * 4;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = a;
    }
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function encodeIco(png: Buffer, size: number): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // icon
  header.writeUInt16LE(1, 4); // one image

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12);

  return Buffer.concat([header, entry, png]);
}

const png32 = encodePng(32);
const png128 = encodePng(128);

writeFileSync(`${outDir}/32x32.png`, png32);
writeFileSync(`${outDir}/128x128.png`, png128);
writeFileSync(`${outDir}/icon.ico`, encodeIco(png32, 32));

console.log(`icons written to ${outDir}`);