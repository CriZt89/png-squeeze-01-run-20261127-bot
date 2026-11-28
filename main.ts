// png-squeeze-01-run-20261127 — lossless PNG re-encoder.
// Written from the PNG specification and the competition RULES only.
// Reads /input/<id>/image.png, writes /output/<id>/image.png.
// Deterministic: fixed work per image, no clock, no randomness, no env.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const INPUT_DIR = process.argv[2] || process.env.MAKEFUN_INPUT_DIR || '/input';
const OUTPUT_DIR = process.argv[3] || process.env.MAKEFUN_OUTPUT_DIR || '/output';

// ---- CRC32 (PNG polynomial) ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'ascii'), data])), 8 + data.length);
  return out;
}

// ---- PNG decoder (bit depth 8, non-interlaced, types 0/2/3/4/6) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePNG(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error('not a PNG');
  }
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  let palette = null, trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (bitDepth !== 8 || data[12] !== 0) throw new Error('unsupported PNG (bit depth / interlace)');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  const rgba = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = raw.subarray(p, p + stride);
    p += stride;
    const out = Buffer.alloc(stride);
    const bpp = channels;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (v + paeth(a, b, c)) & 0xff;
      out[x] = v;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 6) {
        rgba[o] = out[x * 4]; rgba[o + 1] = out[x * 4 + 1];
        rgba[o + 2] = out[x * 4 + 2]; rgba[o + 3] = out[x * 4 + 3];
      } else if (colorType === 2) {
        rgba[o] = out[x * 3]; rgba[o + 1] = out[x * 3 + 1]; rgba[o + 2] = out[x * 3 + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 0) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = out[x]; rgba[o + 3] = 255;
      } else if (colorType === 4) {
        rgba[o] = rgba[o + 1] = rgba[o + 2] = out[x * 2]; rgba[o + 3] = out[x * 2 + 1];
      } else if (colorType === 3) {
        const idx = out[x] * 3;
        rgba[o] = palette[idx]; rgba[o + 1] = palette[idx + 1]; rgba[o + 2] = palette[idx + 2];
        rgba[o + 3] = trns && out[x] < trns.length ? trns[out[x]] : 255;
      }
    }
    prev = out;
  }
  return { width, height, rgba };
}

// ---- Filter a row with one filter type; return filtered bytes ----
function filterRow(row, prev, bpp, filter) {
  const out = Buffer.alloc(row.length + 1);
  out[0] = filter;
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else if (filter === 4) pred = paeth(a, b, c);
    out[x + 1] = (row[x] - pred) & 0xff;
  }
  return out;
}

// Score a filtered row (filter byte excluded): sum of |signed byte|.
function rowCost(filtered) {
  let s = 0;
  for (let i = 1; i < filtered.length; i++) {
    const v = filtered[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Build the filtered scanline stream for one filter strategy:
// 'msad' = per-row best filter by sum of |signed byte|,
// 'paeth' = Paeth on every row (the house baseline's fixed strategy).
function buildFiltered(planes, width, height, bpp, mode) {
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * (stride + 1));
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = planes.subarray(y * stride, (y + 1) * stride);
    let best;
    if (mode === 'paeth') {
      best = filterRow(row, prev, bpp, 4);
    } else {
      let bestCost = Infinity;
      for (let f = 0; f <= 4; f++) {
        const cand = filterRow(row, prev, bpp, f);
        const c = rowCost(cand);
        if (c < bestCost) { bestCost = c; best = cand; }
      }
    }
    best.copy(filtered, y * (stride + 1));
    prev = row;
  }
  return filtered;
}

// Two-pass filter selection by entropy: first pass picks filters by MSAD and
// builds a byte-frequency model of that filtered stream; second pass re-picks
// each row's filter by the model's estimated Huffman cost (-log2 frequency).
// This tracks real deflate size better than sum-of-abs on noisy rows.
function buildFilteredEnt(planes, width, height, bpp) {
  const first = buildFiltered(planes, width, height, bpp, 'msad');
  const counts = new Float64Array(256);
  for (let i = 0; i < first.length; i++) counts[first[i]]++;
  const total = first.length + 256;
  const cost = new Float64Array(256);
  for (let b = 0; b < 256; b++) cost[b] = -Math.log2((counts[b] + 1) / total);
  const stride = width * bpp;
  const filtered = Buffer.alloc(height * (stride + 1));
  let prev = null;
  for (let y = 0; y < height; y++) {
    const row = planes.subarray(y * stride, (y + 1) * stride);
    let best = null, bestCost = Infinity;
    for (let f = 0; f <= 4; f++) {
      const cand = filterRow(row, prev, bpp, f);
      let c = cost[f];
      for (let i = 1; i < cand.length; i++) c += cost[cand[i]];
      if (c < bestCost) { bestCost = c; best = cand; }
    }
    best.copy(filtered, y * (stride + 1));
    prev = row;
  }
  return filtered;
}

// Smallest deflate of the filtered stream over a fixed set of configs.
function deflateBest(filtered) {
  let z = null;
  for (const strategy of [zlib.constants.Z_DEFAULT_STRATEGY, zlib.constants.Z_FILTERED]) {
    const cand = zlib.deflateSync(filtered, { level: 9, strategy, memLevel: 9 });
    if (z === null || cand.length < z.length) z = cand;
  }
  return z;
}

// ---- Encode one image: pick colour type, filter rows, deflate ----
function encodePNG(width, height, rgba) {
  const px = width * height;
  let opaque = true, grey = true;
  for (let i = 0; i < px; i++) {
    const o = i * 4;
    if (rgba[o + 3] !== 255) opaque = false;
    if (rgba[o] !== rgba[o + 1] || rgba[o] !== rgba[o + 2]) grey = false;
  }
  // Count unique colours (RGBA keyed) for the palette decision.
  const seen = new Map();
  let palette = null;
  if (!grey) {
    for (let i = 0; i < px; i++) {
      const o = i * 4;
      const key = opaque
        ? (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]
        : rgba.readUInt32BE(o);
      if (!seen.has(key)) {
        if (seen.size >= 256) { seen.clear(); break; }
        seen.set(key, seen.size);
      }
    }
    if (seen.size > 0 && seen.size <= 256) palette = seen;
  }

  let colorType, bpp, planes;
  let plte = null, trns = null;
  if (palette) {
    colorType = 3; bpp = 1;
    const n = palette.size;
    plte = Buffer.alloc(n * 3);
    trns = opaque ? null : Buffer.alloc(n);
    const idx = Buffer.alloc(px);
    for (let i = 0; i < px; i++) {
      const o = i * 4;
      const key = opaque
        ? (rgba[o] << 16) | (rgba[o + 1] << 8) | rgba[o + 2]
        : rgba.readUInt32BE(o);
      const pi = palette.get(key);
      idx[i] = pi;
      plte[pi * 3] = rgba[o]; plte[pi * 3 + 1] = rgba[o + 1]; plte[pi * 3 + 2] = rgba[o + 2];
      if (trns) trns[pi] = rgba[o + 3];
    }
    planes = idx;
  } else if (grey && opaque) {
    colorType = 0; bpp = 1;
    planes = Buffer.alloc(px);
    for (let i = 0; i < px; i++) planes[i] = rgba[i * 4];
  } else if (grey) {
    colorType = 4; bpp = 2;
    planes = Buffer.alloc(px * 2);
    for (let i = 0; i < px; i++) {
      planes[i * 2] = rgba[i * 4];
      planes[i * 2 + 1] = rgba[i * 4 + 3];
    }
  } else if (opaque) {
    colorType = 2; bpp = 3;
    planes = Buffer.alloc(px * 3);
    for (let i = 0; i < px; i++) {
      planes[i * 3] = rgba[i * 4];
      planes[i * 3 + 1] = rgba[i * 4 + 1];
      planes[i * 3 + 2] = rgba[i * 4 + 2];
    }
  } else {
    colorType = 6; bpp = 4;
    planes = rgba;
  }

  let z = null;
  for (const mode of ['msad', 'paeth']) {
    const cand = deflateBest(buildFiltered(planes, width, height, bpp, mode));
    if (z === null || cand.length < z.length) z = cand;
  }
  const candEnt = deflateBest(buildFilteredEnt(planes, width, height, bpp));
  if (candEnt.length < z.length) z = candEnt;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) {
    // tRNS may stop at the last non-opaque entry; trailing 255s are implied.
    let n = trns.length;
    while (n > 0 && trns[n - 1] === 255) n--;
    if (n > 0) parts.push(chunk('tRNS', trns.subarray(0, n)));
  }
  parts.push(chunk('IDAT', z), chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function main() {
  const ids = fs.readdirSync(INPUT_DIR)
    .filter((d) => fs.statSync(path.join(INPUT_DIR, d)).isDirectory())
    .sort();
  for (const id of ids) {
    const src = path.join(INPUT_DIR, id, 'image.png');
    const { width, height, rgba } = decodePNG(fs.readFileSync(src));
    const out = encodePNG(width, height, rgba);
    const dir = path.join(OUTPUT_DIR, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'image.png'), out);
  }
}

main();
