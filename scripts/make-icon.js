const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const size = 512;

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function insideRoundRect(x, y, left, top, width, height, radius) {
  if (x < left || y < top || x >= left + width || y >= top + height) return false;
  const right = left + width;
  const bottom = top + height;
  let cx = x;
  let cy = y;
  if (x < left + radius && y < top + radius) { cx = left + radius; cy = top + radius; }
  else if (x >= right - radius && y < top + radius) { cx = right - radius - 1; cy = top + radius; }
  else if (x < left + radius && y >= bottom - radius) { cx = left + radius; cy = bottom - radius - 1; }
  else if (x >= right - radius && y >= bottom - radius) { cx = right - radius - 1; cy = bottom - radius - 1; }
  else return true;
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

const pixels = Buffer.alloc(size * size * 4);

function set(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const i = (y * size + x) * 4;
  const srcA = a / 255;
  const dstA = pixels[i + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  pixels[i] = Math.round((r * srcA + pixels[i] * dstA * (1 - srcA)) / outA);
  pixels[i + 1] = Math.round((g * srcA + pixels[i + 1] * dstA * (1 - srcA)) / outA);
  pixels[i + 2] = Math.round((b * srcA + pixels[i + 2] * dstA * (1 - srcA)) / outA);
  pixels[i + 3] = Math.round(outA * 255);
}

function fillRoundRect(left, top, width, height, radius, color) {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      if (insideRoundRect(x, y, left, top, width, height, radius)) {
        set(x, y, color[0], color[1], color[2], color[3]);
      }
    }
  }
}

fillRoundRect(116, 78, 280, 360, 48, [232, 90, 42, 255]);
fillRoundRect(176, 48, 160, 48, 16, [196, 71, 31, 255]);
fillRoundRect(156, 168, 200, 220, 28, [255, 247, 238, 255]);
fillRoundRect(180, 210, 152, 18, 9, [255, 177, 153, 255]);
fillRoundRect(180, 248, 108, 18, 9, [26, 166, 160, 255]);
fillRoundRect(180, 286, 72, 18, 9, [255, 177, 153, 255]);

const raw = Buffer.alloc(size * (size * 4 + 1));
for (let y = 0; y < size; y += 1) {
  const row = y * (size * 4 + 1);
  raw[row] = 0;
  pixels.copy(raw, row + 1, y * size * 4, (y + 1) * size * 4);
}

function u32(n) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n);
  return buf;
}

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', Buffer.concat([u32(size), u32(size), Buffer.from([8, 6, 0, 0, 0])])),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const dest = path.join(__dirname, '../src/icon.png');
fs.writeFileSync(dest, png);
console.log(`Wrote ${dest}`);
