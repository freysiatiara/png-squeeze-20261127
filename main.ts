// Squeeze screenshots into the smallest PNG, losslessly.
// Entry for make.fun png-squeeze-01-run-20261127.
// Strategy: decode the PNG, reduce the colour form (palette / grey / tRNS key),
// pick per-row PNG filters (fixed, min-sum, fewest-pairs, brute-force), then
// compress the filtered bytes with the best of zlib level 9 and a hand-written
// optimal-parse DEFLATE. Fully deterministic: no clock, no randomness, no
// environment-driven variation; work is budgeted by input size only.
import { deflateSync, inflateSync } from 'node:zlib';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[n] = c;
}
function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG I/O
const PNG_SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = PNG_SIG.length;
  for (const [, d] of chunks) size += 12 + d.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = PNG_SIG.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 into RGBA.
function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = PNG_SIG.length;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (at + 8 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  const bpp = CHANS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = (palette as Uint8Array).length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = (palette as Uint8Array)[e * 3];
      lut[e * 4 + 1] = (palette as Uint8Array)[e * 3 + 1];
      lut[e * 4 + 2] = (palette as Uint8Array)[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------- analysis
interface Colour { r: number; g: number; b: number; a: number; key: number; count: number }

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, Colour>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, { r, g, b, a, key, count: 1 });
      } else {
        c.count++;
      }
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: (number | string)[];
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) as number;
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns, filters: [] };
}

const FILTERS_CHANNELS: (number | string)[] = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    const byCount = paletteForm(rgba, colours, 'count');
    byCount.filters = [0];
    forms.push(byCount);
    const byLum = paletteForm(rgba, colours, 'luminance');
    byLum.filters = [0, 'minsum', 'brute'];
    forms.push(byLum);
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;

function filtered(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  choice: number | string,
  raw?: Uint8Array,
): Uint8Array {
  const stride = width * bpp;
  const out = raw ?? new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      out[at] = choice;
      filterRow(choice, cur, prev, bpp, out.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = out.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    out.set(trial[type], at);
  }
  return out;
}

function chunkBytes(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen every form/filter choice with zlib level 6 and keep the smallest.
function screen(rgba: Uint8Array, width: number, height: number): { form: Form; data: Uint8Array; bytes: number } {
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  let spare: Uint8Array | null = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, { level: 6, memLevel: 8 });
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else {
        spare = data;
      }
    }
  }
  return best as { form: Form; data: Uint8Array; bytes: number };
}

function pngOfForm(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- DEFLATE
// Hand-written optimal-parse DEFLATE (zopfli-style, my own implementation):
// hash-chain LZ77 match finding, dynamic Huffman with 15-bit length limit,
// shortest-path parse over the block, 1-2 re-parse iterations. Per block the
// smaller of the dynamic and the fixed-Huffman encoding is kept; per image
// the smaller of this stream and zlib level 9 is kept (verified by a
// round-trip inflate before it is trusted).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Longest length sharing each length code (candidate match lengths in the parse).
const LEN_GROUP_MAX = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 18, 22, 26, 30, 34, 42, 50, 58, 66, 82, 98, 114, 130, 162, 194, 226, 258];
const LEN_SYM = new Int32Array(259);
const LEN_SYM_EXTRA = new Int32Array(259);
for (let l = 3; l <= 258; l++) {
  let idx = 0;
  while (idx + 1 < 29 && LEN_BASE[idx + 1] <= l) idx++;
  LEN_SYM[l] = idx;
  LEN_SYM_EXTRA[l] = l - LEN_BASE[idx];
}
const DIST_SYM = new Int32Array(32769);
const DIST_SYM_EXTRA = new Int32Array(32769);
for (let d = 1; d <= 32768; d++) {
  let idx = 0;
  while (idx + 1 < 30 && DIST_BASE[idx + 1] <= d) idx++;
  DIST_SYM[d] = idx;
  DIST_SYM_EXTRA[d] = d - DIST_BASE[idx];
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// Huffman code lengths for `freq` (Uint32Array), limited to maxBits, by the
// standard tree build + overflow fix, lengths reassigned by frequency.
function buildLengths(freq: Uint32Array, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let count = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) count++;
  if (count === 0) return lengths;
  if (count === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    return lengths;
  }
  // Symbols sorted by frequency ascending (ties by symbol, for determinism).
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  syms.sort((a, b) => freq[a] - freq[b] || a - b);
  // Two-queue Huffman tree. Nodes: leaves are symbols, internal nodes are
  // created in non-decreasing frequency order.
  const nodeFreq: number[] = [];
  const nodeSym: number[] = [];
  const nodeLeft: number[] = [];
  const nodeRight: number[] = [];
  for (const s of syms) {
    nodeFreq.push(freq[s]);
    nodeSym.push(s);
    nodeLeft.push(-1);
    nodeRight.push(-1);
  }
  let q1 = 0;
  const q2: number[] = [];
  let q2i = 0;
  const takeSmallest = (): number => {
    if (q2i >= q2.length) return q1++;
    if (q1 >= syms.length) return q2[q2i++];
    if (nodeFreq[q1] <= nodeFreq[q2[q2i]]) return q1++;
    return q2[q2i++];
  };
  while (syms.length - q1 + (q2.length - q2i) > 1) {
    const a = takeSmallest();
    const b = takeSmallest();
    const id = nodeFreq.length;
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeSym.push(-1);
    nodeLeft.push(a);
    nodeRight.push(b);
    q2.push(id);
  }
  const root = q2.length > q2i ? q2[q2i] : q1 - 1;
  // Depths by traversal.
  const depths = new Int32Array(nodeFreq.length);
  const stack: number[] = [root];
  depths[root] = 0;
  let maxDepth = 0;
  while (stack.length > 0) {
    const id = stack.pop() as number;
    const d = depths[id];
    if (nodeLeft[id] !== -1) {
      depths[nodeLeft[id]] = d + 1;
      depths[nodeRight[id]] = d + 1;
      if (d + 1 > maxDepth) maxDepth = d + 1;
      stack.push(nodeLeft[id], nodeRight[id]);
    }
  }
  // Length histogram, depths clamped to maxBits, overflow counted.
  const blCount = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (const s of syms) {
    const d = depths[s];
    if (d > maxBits) {
      blCount[maxBits]++;
      overflow++;
    } else {
      blCount[d]++;
    }
  }
  while (overflow > 0) {
    let m = maxBits - 1;
    while (m > 0 && blCount[m] === 0) m--;
    if (m <= 0) break; // cannot happen while count < 2^maxBits; guard anyway
    blCount[m]--;
    blCount[m + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  // Reassign lengths by frequency: most frequent symbols get the shortest.
  const byFreq = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let k = 0; k < blCount[bits] && at < byFreq.length; k++) lengths[byFreq[at++]] = bits;
  }
  return lengths;
}

// Canonical Huffman codes from lengths, bit-reversed so they can be written
// straight into the LSB-first bit stream.
function reverseBits(code: number, len: number): number {
  let r = 0;
  for (let i = 0; i < len; i++) {
    r = (r << 1) | (code & 1);
    code >>>= 1;
  }
  return r;
}

function canonicalCodes(lengths: Uint8Array): Uint32Array {
  let maxLen = 0;
  for (const l of lengths) if (l > maxLen) maxLen = l;
  const blCount = new Int32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxLen + 2);
  let code = 0;
  for (let bits = 1; bits <= maxLen; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let sym = 0; sym < lengths.length; sym++) {
    const l = lengths[sym];
    if (l > 0) codes[sym] = reverseBits(nextCode[l]++, l);
  }
  return codes;
}

// Fixed Huffman tables (RFC 1951).
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);
const FIXED_LIT_CODE = canonicalCodes(FIXED_LIT_LEN);
const FIXED_DIST_CODE = canonicalCodes(FIXED_DIST_LEN);

class BitWriter {
  buf: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(size);
  }
  grow(): void {
    const next = new Uint8Array(this.buf.length * 2 + 1024);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }
  writeBits(value: number, count: number): void {
    if (count === 0) return;
    this.bitBuf |= (value & ((1 << count) - 1)) << this.bitCnt;
    this.bitCnt += count;
    while (this.bitCnt >= 8) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.bitCnt > 0) {
      if (this.pos >= this.buf.length) this.grow();
      this.buf[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
    return this.buf.subarray(0, this.pos);
  }
}

// A set of code lengths is a complete prefix code when its Kraft sum is 1.
function kraftComplete(lengths: Uint8Array, maxBits: number): boolean {
  let sum = 0;
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) sum += 1 << (maxBits - l);
  }
  return sum === 1 << maxBits;
}
// A parse: ops[i] < 256 is a literal byte; ops[i] >= 256 is a match with
// length (ops[i] >>> 15) & 0x1ff and distance ops[i] & 0x7fff
// (a match encodes as (length << 15) | distance, always >= 3 << 15).
type Parse = Int32Array;

function countFrequencies(ops: Parse): { litFreq: Uint32Array; distFreq: Uint32Array } {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op < 256) {
      litFreq[op]++;
    } else {
      const len = (op >>> 15) & 0x1ff;
      const dist = op & 0x7fff;
      litFreq[257 + LEN_SYM[len]]++;
      distFreq[DIST_SYM[dist]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

// Cost in bits of a parse under given code lengths (no header).
function parseBitCost(ops: Parse, litLen: Uint8Array, distLen: Uint8Array): number {
  let bits = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op < 256) {
      bits += litLen[op];
    } else {
      const len = (op >>> 15) & 0x1ff;
      const dist = op & 0x7fff;
      bits += litLen[257 + LEN_SYM[len]] + LEN_SYM_EXTRA[len];
      bits += distLen[DIST_SYM[dist]] + DIST_SYM_EXTRA[dist];
    }
  }
  bits += litLen[256];
  return bits;
}

// Emit the code-length-code RLE of the combined lit/dist lengths, and write
// the dynamic header + symbols for `ops` into `bw`.
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitDynamicBlock(bw: BitWriter, ops: Parse, isLast: boolean, litLen: Uint8Array, distLen: Uint8Array): void {
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(2, 2); // dynamic
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const lens = new Uint8Array(hlit + hdist);
  lens.set(litLen.subarray(0, hlit), 0);
  lens.set(distLen.subarray(0, hdist), hlit);
  // RLE the lengths into code-length symbols.
  const clSyms: number[] = [];
  const clExtra: number[] = [];
  let i = 0;
  while (i < lens.length) {
    const v = lens[i];
    let run = 1;
    while (i + run < lens.length && lens[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        clSyms.push(18);
        clExtra.push(take - 11);
        r -= take;
      }
      if (r >= 3) {
        clSyms.push(17);
        clExtra.push(r - 3);
        r = 0;
      }
      while (r-- > 0) {
        clSyms.push(0);
        clExtra.push(0);
      }
    } else {
      clSyms.push(v);
      clExtra.push(0);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        clSyms.push(16);
        clExtra.push(take - 3);
        r -= take;
      }
      while (r-- > 0) {
        clSyms.push(v);
        clExtra.push(0);
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const s of clSyms) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  // A single code-length symbol is fine for the CL tree, but give it a
  // partner so the tree is complete either way.
  let used = 0;
  let onlySym = -1;
  for (let s = 0; s < 19; s++) {
    if (clLen[s] > 0) {
      used++;
      onlySym = s;
    }
  }
  if (used === 1) {
    const partner = onlySym === 18 ? 17 : 18;
    clLen[partner] = 1;
    clLen[onlySym] = 1;
  }
  if (!kraftComplete(clLen, 7)) throw new Error('bad code-length code');
  const clCode = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  const clExtraBits = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 3, 7];
  for (let k = 0; k < clSyms.length; k++) {
    const s = clSyms[k];
    bw.writeBits(clCode[s], clLen[s]);
    bw.writeBits(clExtra[k], clExtraBits[s]);
  }
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  emitSymbols(bw, ops, litLen, distLen, litCode, distCode);
}

function emitSymbols(
  bw: BitWriter,
  ops: Parse,
  litLen: Uint8Array,
  distLen: Uint8Array,
  litCode: Uint32Array,
  distCode: Uint32Array,
): void {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op < 256) {
      bw.writeBits(litCode[op], litLen[op]);
    } else {
      const len = (op >>> 15) & 0x1ff;
      const dist = op & 0x7fff;
      const lsym = 257 + LEN_SYM[len];
      bw.writeBits(litCode[lsym], litLen[lsym]);
      bw.writeBits(LEN_SYM_EXTRA[len], LEN_EXTRA[LEN_SYM[len]]);
      const dsym = DIST_SYM[dist];
      bw.writeBits(distCode[dsym], distLen[dsym]);
      bw.writeBits(DIST_SYM_EXTRA[dist], DIST_EXTRA[dsym]);
    }
  }
  bw.writeBits(litCode[256], litLen[256]);
}

function emitFixedBlock(bw: BitWriter, ops: Parse, isLast: boolean): void {
  bw.writeBits(isLast ? 1 : 0, 1);
  bw.writeBits(1, 2); // fixed
  emitSymbols(bw, ops, FIXED_LIT_LEN, FIXED_DIST_LEN, FIXED_LIT_CODE, FIXED_DIST_CODE);
}

// ---------------------------------------------------------------- LZ77
const HASH_BITS = 17;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;

class Matcher {
  head = new Int32Array(HASH_SIZE);
  prev: Int32Array;
  data: Uint8Array;
  matchLens = new Int32Array(8);
  matchDists = new Int32Array(8);
  constructor(data: Uint8Array) {
    this.prev = new Int32Array(data.length);
    this.data = data;
    this.head.fill(-1);
  }
  hashAt(i: number): number {
    const d = this.data;
    const h = (d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2];
    return (Math.imul(h, 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
  }
  insert(i: number): void {
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Longest matches at `i` (block ends at `end`); returns pair count.
  find(i: number, end: number, maxDepth: number): number {
    const d = this.data;
    const maxLen = Math.min(258, end - i);
    if (maxLen < 3) return 0;
    const h = this.hashAt(i);
    let p = this.head[h];
    let best = 2;
    let count = 0;
    let steps = 0;
    const minPos = i - 32768;
    while (p !== -1 && steps < maxDepth) {
      if (p < minPos) break;
      if (d[p] === d[i] && d[p + 1] === d[i + 1] && d[p + 2] === d[i + 2]) {
        let len = 3;
        while (len < maxLen && d[p + len] === d[i + len]) len++;
        if (len > best) {
          best = len;
          if (count === 0 || len > this.matchLens[count - 1]) {
            if (count < 8) {
              this.matchLens[count] = len;
              this.matchDists[count] = i - p;
              count++;
            }
          }
          if (len >= maxLen) break;
          if (len >= 64 && steps >= 4) break;
        }
      }
      p = this.prev[p];
      steps++;
    }
    return count;
  }
}

// Shortest-path parse of data[start, end) under the given code lengths
// (in 1/16 bit units). Writes the parse into `opsOut`, returns op count.
function optimalParse(
  data: Uint8Array,
  start: number,
  end: number,
  litLen16: Int32Array,
  distLen16: Int32Array,
  matcher: Matcher,
  maxDepth: number,
  maxPairs: number,
  maxLenCands: number,
  cost: Int32Array,
  prevPos: Int32Array,
  decLen: Int16Array,
  decDist: Int32Array,
  opsOut: Int32Array,
): number {
  const n = end - start;
  cost.fill(0x3fffffff, 0, n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    const pos = start + i;
    const litCost = ci + litLen16[data[pos]];
    if (litCost < cost[i + 1]) {
      cost[i + 1] = litCost;
      prevPos[i + 1] = i;
      decLen[i + 1] = 0;
    }
    const pairs = matcher.find(pos, end, maxDepth);
    const usePairs = pairs < maxPairs ? pairs : maxPairs;
    for (let k = 0; k < usePairs; k++) {
      const len = matcher.matchLens[k];
      const dist = matcher.matchDists[k];
      const dsym = DIST_SYM[dist];
      const dcost = distLen16[dsym] + DIST_EXTRA[dsym] * 16;
      // Candidate lengths: the longest group-max lengths at or below len,
      // plus len itself. At most maxLenCands of them.
      let cands = 0;
      for (let g = LEN_GROUP_MAX.length - 1; g >= 0 && cands < maxLenCands; g--) {
        const l = LEN_GROUP_MAX[g];
        if (l > len) continue;
        cands++;
        const lsym = 257 + LEN_SYM[l];
        const c = ci + litLen16[lsym] + LEN_SYM_EXTRA[l] * 16 + dcost;
        const j = i + l;
        if (c < cost[j]) {
          cost[j] = c;
          prevPos[j] = i;
          decLen[j] = l;
          decDist[j] = dist;
        }
      }
      if (len !== LEN_GROUP_MAX[LEN_GROUP_MAX.length - 1] && cands < maxLenCands + 1) {
        // `len` itself when it is not already a group max.
        let isGroupMax = false;
        for (let g = 0; g < LEN_GROUP_MAX.length; g++) if (LEN_GROUP_MAX[g] === len) { isGroupMax = true; break; }
        if (!isGroupMax) {
          const lsym = 257 + LEN_SYM[len];
          const c = ci + litLen16[lsym] + LEN_SYM_EXTRA[len] * 16 + dcost;
          const j = i + len;
          if (c < cost[j]) {
            cost[j] = c;
            prevPos[j] = i;
            decLen[j] = len;
            decDist[j] = dist;
          }
        }
      }
    }
    matcher.insert(pos);
  }
  // Backtrack into opsOut (forward order).
  let ops = 0;
  let j = n;
  const rev = opsOut; // reuse as scratch in reverse, then reverse in place
  let r = 0;
  while (j > 0) {
    const i = prevPos[j];
    const l = decLen[j];
    if (l === 0) {
      rev[r++] = data[start + i];
    } else {
      rev[r++] = (l << 15) + decDist[j];
    }
    j = i;
  }
  // Reverse rev[0..r) into forward order.
  for (let a = 0, b = r - 1; a < b; a++, b--) {
    const tmp = rev[a];
    rev[a] = rev[b];
    rev[b] = tmp;
  }
  ops = r;
  return ops;
}

const BLOCK_SIZE = 262144;

// Effort tiers by filtered-data size (deterministic, never by clock).
function effortFor(size: number): { depth: number; iters: number; pairs: number; lenCands: number } {
  if (size <= 1200000) return { depth: 32, iters: 2, pairs: 4, lenCands: 8 };
  if (size <= 3000000) return { depth: 16, iters: 1, pairs: 3, lenCands: 6 };
  return { depth: 8, iters: 1, pairs: 2, lenCands: 4 };
}

function deflateOptimal(data: Uint8Array): Uint8Array | null {
  const effort = effortFor(data.length);
  const matcher = new Matcher(data);
  const cost = new Int32Array(BLOCK_SIZE + 1);
  const prevPos = new Int32Array(BLOCK_SIZE + 1);
  const decLen = new Int16Array(BLOCK_SIZE + 1);
  const decDist = new Int32Array(BLOCK_SIZE + 1);
  const opsBuf = new Int32Array(BLOCK_SIZE + 1);
  // Estimate output size generously and grow if needed.
  const bw = new BitWriter(data.length + 65536);
  for (let bs = 0; bs < data.length; bs += BLOCK_SIZE) {
    const be = Math.min(data.length, bs + BLOCK_SIZE);
    const isLast = be === data.length;
    // Iteration 1: fixed Huffman lengths as the cost model.
    const litLen16a = new Int32Array(288);
    const distLen16a = new Int32Array(30);
    for (let s = 0; s < 288; s++) litLen16a[s] = FIXED_LIT_LEN[s] * 16;
    for (let s = 0; s < 30; s++) distLen16a[s] = FIXED_DIST_LEN[s] * 16;
    matcher.head.fill(-1);
    const nOps1 = optimalParse(data, bs, be, litLen16a, distLen16a, matcher, effort.depth, effort.pairs, effort.lenCands, cost, prevPos, decLen, decDist, opsBuf);
    const ops1 = opsBuf.subarray(0, nOps1);
    const freq1 = countFrequencies(ops1);
    const litLen1 = buildLengths(freq1.litFreq, 15);
    const distLen1 = buildLengths(freq1.distFreq, 15);
    // A block with no matches uses fixed Huffman (avoids a degenerate
    // distance tree).
    let hasMatch = false;
    for (let i = 0; i < freq1.distFreq.length; i++) if (freq1.distFreq[i] > 0) { hasMatch = true; break; }
    if (!hasMatch) {
      emitFixedBlock(bw, ops1, isLast);
      continue;
    }
    // One dummy distance symbol when only one is used, so the tree is full.
    let distUsed = 0;
    let onlyDist = -1;
    for (let s = 0; s < 30; s++) if (distLen1[s] > 0) { distUsed++; onlyDist = s; }
    if (distUsed === 1) {
      const dummy = onlyDist === 0 ? 1 : 0;
      distLen1[dummy] = 1;
      distLen1[onlyDist] = 1;
    }
    // A malformed Huffman tree falls back to fixed Huffman for this block.
    if (!kraftComplete(litLen1, 15) || !kraftComplete(distLen1, 15)) {
      emitFixedBlock(bw, ops1, isLast);
      continue;
    }
    let bestOps: Parse = ops1;
    let bestLitLen = litLen1;
    let bestDistLen = distLen1;
    let bestBits = parseBitCost(ops1, litLen1, distLen1);
    if (effort.iters >= 2) {
      const litLen16b = new Int32Array(288);
      const distLen16b = new Int32Array(30);
      for (let s = 0; s < 288; s++) litLen16b[s] = litLen1[s] * 16;
      for (let s = 0; s < 30; s++) distLen16b[s] = distLen1[s] * 16;
      matcher.head.fill(-1);
      const opsBuf2 = new Int32Array(BLOCK_SIZE + 1);
      const nOps2 = optimalParse(data, bs, be, litLen16b, distLen16b, matcher, effort.depth, effort.pairs, effort.lenCands, cost, prevPos, decLen, decDist, opsBuf2);
      const ops2 = opsBuf2.subarray(0, nOps2);
      const freq2 = countFrequencies(ops2);
      const litLen2 = buildLengths(freq2.litFreq, 15);
      const distLen2 = buildLengths(freq2.distFreq, 15);
      let hasMatch2 = false;
      for (let i = 0; i < freq2.distFreq.length; i++) if (freq2.distFreq[i] > 0) { hasMatch2 = true; break; }
      if (hasMatch2) {
        let du2 = 0;
        let od2 = -1;
        for (let s = 0; s < 30; s++) if (distLen2[s] > 0) { du2++; od2 = s; }
        if (du2 === 1) {
          const dummy = od2 === 0 ? 1 : 0;
          distLen2[dummy] = 1;
          distLen2[od2] = 1;
        }
        if (!kraftComplete(litLen2, 15) || !kraftComplete(distLen2, 15)) {
          // Keep the iteration-1 parse.
        } else {
          const bits2 = parseBitCost(ops2, litLen2, distLen2);
          if (bits2 < bestBits) {
            bestOps = ops2;
            bestLitLen = litLen2;
            bestDistLen = distLen2;
            bestBits = bits2;
          }
        }
      }
    }
    // Dynamic vs fixed for this parse.
    const fixedBits = parseBitCost(bestOps, FIXED_LIT_LEN, FIXED_DIST_LEN);
    if (fixedBits <= bestBits + 400) {
      emitFixedBlock(bw, bestOps, isLast);
    } else {
      emitDynamicBlock(bw, bestOps, isLast, bestLitLen, bestDistLen);
    }
  }
  const deflate = bw.finish();
  const out = new Uint8Array(2 + deflate.length + 4);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(deflate, 2);
  new DataView(out.buffer).setUint32(2 + deflate.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- per image
function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const { form, data } = screen(rgba, width, height);
  const zlib9 = deflateSync(data, { level: 9, memLevel: 9 });
  let best = zlib9;
  try {
    const opt = deflateOptimal(data);
    if (opt !== null && opt.length < best.length) {
      // Trust the hand-written stream only if it round-trips exactly.
      const back = inflateSync(opt);
      let same = back.length === data.length;
      if (same) {
        for (let i = 0; i < data.length; i++) {
          if (back[i] !== data[i]) {
            same = false;
            break;
          }
        }
      }
      if (same) best = opt;
    }
  } catch {
    // Any failure in the hand-written path falls back to zlib level 9.
  }
  return pngOfForm(width, height, form, best);
}


// ---------------------------------------------------------------- main
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(IN_DIR).sort()) {
  const img = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  const png = encodeImage(img.rgba, img.width, img.height);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  const outPath = join(OUT_DIR, id, 'image.png');
  writeFileSync(outPath, png);
  chmodSync(outPath, 0o644);
}
