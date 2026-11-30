import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const r = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = x + 0.5;
      const ny = y + 0.5;
      const idx = (y * size + x) * 4;

      // Rounded rect SDF
      const cx = Math.max(r, Math.min(size - r, nx));
      const cy = Math.max(r, Math.min(size - r, ny));
      const edgeDist = Math.hypot(nx - cx, ny - cy) - r;

      if (edgeDist > 0.75) {
        buf[idx + 3] = 0;
        continue;
      }

      // Gradient slate-indigo background
      const t = (nx + ny) / (2 * size);
      let red = Math.round(15 + t * 18);
      let green = Math.round(23 + t * 22);
      let blue = Math.round(42 + t * 48);

      // Blue headset/arc + support bolt glyph
      const u = nx / size;
      const v = ny / size;
      const arcDist = Math.abs(Math.hypot(u - 0.5, v - 0.52) - 0.25);
      const isUpperArc = v <= 0.56 && arcDist < 0.065;
      const leftCup = Math.hypot((u - 0.25) / 0.075, (v - 0.56) / 0.11) <= 1;
      const rightCup = Math.hypot((u - 0.75) / 0.075, (v - 0.56) / 0.11) <= 1;
      const boltTop = distToSegment(u, v, 0.53, 0.37, 0.43, 0.55) < 0.042;
      const boltMid = distToSegment(u, v, 0.43, 0.55, 0.57, 0.55) < 0.036;
      const boltBot = distToSegment(u, v, 0.57, 0.55, 0.47, 0.73) < 0.042;

      if (isUpperArc || leftCup || rightCup) {
        red = 59;
        green = 130;
        blue = 246;
      }
      if (boltTop || boltMid || boltBot) {
        red = 56;
        green = 189;
        blue = 248;
      }

      const alpha = edgeDist > -0.75 ? Math.round((0.75 - edgeDist) / 1.5 * 255) : 255;
      buf[idx] = red;
      buf[idx + 1] = green;
      buf[idx + 2] = blue;
      buf[idx + 3] = Math.max(0, Math.min(255, alpha));
    }
  }

  return encodePng(size, size, buf);
}

export function generateExtensionIcons(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    fs.writeFileSync(path.join(outDir, `icon${size}.png`), renderIcon(size));
  }
}
