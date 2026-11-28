// Generates the toolbar icons (a waveform with a cut-out centre) as PNGs, no dependencies.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size) {
  const px = Buffer.alloc(size * (size * 4 + 1));
  const r = size / 2;
  const bars = 7;
  const heights = [0.35, 0.6, 0.85, 0.25, 0.85, 0.6, 0.35];
  for (let y = 0; y < size; y++) {
    px[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const o = y * (size * 4 + 1) + 1 + x * 4;
      // rounded square background with violet->teal gradient
      const cx = Math.abs(x + 0.5 - r), cy = Math.abs(y + 0.5 - r);
      const k = size * 0.22, e = r - k;
      const dx = Math.max(0, cx - e), dy = Math.max(0, cy - e);
      const inside = dx * dx + dy * dy <= k * k;
      if (!inside) { px.writeUInt32BE(0, o); continue; }
      const t = (x + y) / (2 * size);
      let R = Math.round(124 * (1 - t) + 34 * t), G = Math.round(92 * (1 - t) + 211 * t), B = Math.round(255 * (1 - t) + 166 * t);
      // white bars
      const bw = size / (bars * 2 + 1);
      const bi = Math.floor((x - bw) / (2 * bw));
      const inBar = x >= bw && bi < bars && (x - bw) % (2 * bw) < bw;
      if (inBar) {
        const h = heights[bi] * size * 0.7;
        if (Math.abs(y + 0.5 - r) <= h / 2) { R = G = B = 255; }
      }
      px[o] = R; px[o + 1] = G; px[o + 2] = B; px[o + 3] = 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(px)), chunk('IEND', Buffer.alloc(0))]);
}
for (const s of [16, 32, 48, 128]) writeFileSync(`public/icons/icon${s}.png`, png(s));
console.log('icons written');
