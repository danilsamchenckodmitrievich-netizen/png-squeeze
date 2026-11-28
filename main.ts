// png-squeeze v3 — lossless PNG minimizer, pure Node 22 stdlib (zlib only).
// No custom deflate: all compression is zlib.deflateSync with screened settings.
// Deterministic: no clock, no randomness, no env-dependent choices (only
// input/output dirs come from the environment, as the harness requires).
// Forms: palette (<=256 colors), grey, grey+alpha, grey/RGB + tRNS key,
// RGB, RGBA — bit depth 8 only, chunks IHDR/PLTE/tRNS/IDAT/IEND only.
// Filter search: fixed 0-4, per-row minsum, per-row min-distinct-pairs,
// per-row brute with a 32 KiB dictionary of already-chosen output (level 4).
// Strategies are screened at zlib level 6 / memLevel 8; the global top 2
// finalists are re-encoded with an 11-combo zlib sweep.
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

const Z = zlib.constants;

// ---------- CRC32 ----------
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
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------- PNG decode (bit depth 8, non-interlaced, types 0,2,3,4,6) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
function decodePng(buf) {
  let pos = 8;
  let w = 0, h = 0, colorType = 6, bitDepth = 8;
  const idat = [];
  let plte = null, trns = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === "PLTE") { plte = data; }
    else if (type === "tRNS") { trns = data; }
    else if (type === "IDAT") { idat.push(data); }
    else if (type === "IEND") { break; }
    pos += 12 + len;
  }
  if (bitDepth !== 8) throw new Error("unsupported bit depth " + bitDepth);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error("unsupported color type " + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const px = new Uint8Array(w * h * channels);
  let src = 0;
  const prev = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[src++];
    const row = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const v = raw[src++];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + (x >= channels ? row[x - channels] : 0);
      else if (f === 2) r = v + prev[x];
      else if (f === 3) r = v + (((x >= channels ? row[x - channels] : 0) + prev[x]) >> 1);
      else r = v + paeth(x >= channels ? row[x - channels] : 0, prev[x], x >= channels ? prev[x - channels] : 0);
      row[x] = r & 255;
    }
    prev.set(row);
  }
  const rgba = new Uint8Array(w * h * 4);
  if (colorType === 6) { rgba.set(px); }
  else if (colorType === 2) {
    for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
      rgba[j] = px[i]; rgba[j + 1] = px[i + 1]; rgba[j + 2] = px[i + 2]; rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < px.length; i++, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = px[i]; rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < px.length; i += 2, j += 4) {
      rgba[j] = rgba[j + 1] = rgba[j + 2] = px[i]; rgba[j + 3] = px[i + 1];
    }
  } else if (colorType === 3) {
    for (let i = 0, j = 0; i < px.length; i++, j += 4) {
      const idx = px[i] * 3;
      rgba[j] = plte[idx]; rgba[j + 1] = plte[idx + 1]; rgba[j + 2] = plte[idx + 2];
      rgba[j + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
    }
  }
  return { w, h, rgba };
}

// ---------- Analysis ----------
function analyze(rgba) {
  const counts = new Map();
  let grey = true, opaque = true;
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2], a = rgba[i + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    const key = (r << 24) | (g << 16) | (b << 8) | a;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return { counts, grey, opaque, distinct: counts.size };
}

// Single fully-transparent colour (alpha 0) never used by an opaque pixel,
// or null. If it exists, the image can be stored as grey/RGB + tRNS key.
function findTrnsKey(rgba, grey) {
  let keyVal = null, keyRgb = null;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    if (grey) {
      const g = rgba[i * 4];
      if (keyVal === null) keyVal = g;
      else if (keyVal !== g) return null;
    } else {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      if (keyRgb === null) keyRgb = [r, g, b];
      else if (keyRgb[0] !== r || keyRgb[1] !== g || keyRgb[2] !== b) return null;
    }
  }
  if (grey) {
    if (keyVal === null) return null;
    for (let i = 0; i < n; i++) {
      if (rgba[i * 4 + 3] === 255 && rgba[i * 4] === keyVal) return null;
    }
    return keyVal;
  }
  if (keyRgb === null) return null;
  for (let i = 0; i < n; i++) {
    if (rgba[i * 4 + 3] === 255 && rgba[i * 4] === keyRgb[0] &&
        rgba[i * 4 + 1] === keyRgb[1] && rgba[i * 4 + 2] === keyRgb[2]) return null;
  }
  return keyRgb;
}

// ---------- Palette orderings ----------
function paletteOrderings(colors) {
  const n = colors.length;
  const idx = [...Array(n).keys()];
  const byFreq = [...idx].sort((a, b) => {
    const d = colors[b].count - colors[a].count;
    if (d) return d;
    return colors[a].key - colors[b].key;
  });
  const lum = (c) => 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
  const byLum = [...idx].sort((a, b) => {
    const d = lum(colors[a]) - lum(colors[b]);
    if (d) return d;
    const d2 = colors[b].count - colors[a].count;
    if (d2) return d2;
    return colors[a].key - colors[b].key;
  });
  const byLex = [...idx].sort((a, b) => {
    const ca = colors[a], cb = colors[b];
    if (ca.r !== cb.r) return ca.r - cb.r;
    if (ca.g !== cb.g) return ca.g - cb.g;
    if (ca.b !== cb.b) return ca.b - cb.b;
    if (ca.a !== cb.a) return ca.a - cb.a;
    return ca.count - cb.count;
  });
  const morton = (c) => {
    let m = 0;
    for (let bit = 0; bit < 8; bit++) {
      m |= ((c.r >> bit) & 1) << (3 * bit + 2);
      m |= ((c.g >> bit) & 1) << (3 * bit + 1);
      m |= ((c.b >> bit) & 1) << (3 * bit);
    }
    return m;
  };
  const byMorton = [...idx].sort((a, b) => {
    const d = morton(colors[a]) - morton(colors[b]);
    if (d) return d;
    return colors[b].count - colors[a].count;
  });
  const bySum = [...idx].sort((a, b) => {
    const sa = colors[a].r + colors[a].g + colors[a].b;
    const sb = colors[b].r + colors[b].g + colors[b].b;
    if (sa !== sb) return sa - sb;
    return colors[b].count - colors[a].count;
  });
  const byNN = [];
  const used = new Uint8Array(n);
  let cur = byFreq[0];
  byNN.push(cur); used[cur] = 1;
  for (let k = 1; k < n; k++) {
    const cc = colors[cur];
    let best = -1, bestD = Infinity;
    for (let j = 0; j < n; j++) {
      if (used[j]) continue;
      const cj = colors[j];
      const dr = cc.r - cj.r, dg = cc.g - cj.g, db = cc.b - cj.b, da = (cc.a - cj.a) * 2;
      const d = dr * dr + dg * dg + db * db + da * da;
      if (d < bestD || (d === bestD && colors[j].count > colors[best].count)) { bestD = d; best = j; }
    }
    byNN.push(best); used[best] = 1; cur = best;
  }
  // Transparent entries first (stable): keeps tRNS short.
  const transFirst = (order) => {
    const t = [], o = [];
    for (const i of order) (colors[i].a !== 255 ? t : o).push(i);
    return t.concat(o);
  };
  const seen = new Set();
  const out = [];
  for (const o of [byFreq, byLum, byLex, byMorton, bySum, byNN]) {
    const t = transFirst(o);
    const s = t.join(",");
    if (!seen.has(s)) { seen.add(s); out.push(t); }
  }
  return out;
}

function buildPalette(rgba, colors, order) {
  const n = colors.length;
  const posOf = new Int32Array(n);
  for (let p = 0; p < n; p++) posOf[order[p]] = p;
  const keyToIdx = new Map();
  for (let i = 0; i < n; i++) keyToIdx.set(colors[i].key, i);
  const data = new Uint8Array(rgba.length / 4);
  for (let i = 0, j = 0; i < rgba.length; i += 4, j++) {
    const key = (rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3];
    data[j] = posOf[keyToIdx.get(key)];
  }
  const rgb = new Uint8Array(n * 3);
  const alpha = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    const c = colors[order[p]];
    rgb[p * 3] = c.r; rgb[p * 3 + 1] = c.g; rgb[p * 3 + 2] = c.b;
    alpha[p] = c.a;
  }
  let trnsLen = n;
  while (trnsLen > 0 && alpha[trnsLen - 1] === 255) trnsLen--;
  return { data, rgb, alpha, trnsLen };
}

// ---------- Filtering ----------
// Per-row minsum filter (cheap path for palette-ordering screening).
function filterMinsum(data, bpp, w, h) {
  const stride = w * bpp;
  const out = Buffer.alloc(h * (stride + 1));
  const variants = [];
  for (let v = 0; v < 5; v++) variants.push(new Uint8Array(stride));
  const sums = new Float64Array(5);
  for (let y = 0; y < h; y++) {
    const src = y * stride, prev = y > 0 ? src - stride : -1;
    sums.fill(0);
    for (let x = 0; x < stride; x++) {
      const cur = data[src + x];
      const left = x >= bpp ? data[src + x - bpp] : 0;
      const up = prev >= 0 ? data[prev + x] : 0;
      const upLeft = prev >= 0 && x >= bpp ? data[prev + x - bpp] : 0;
      const v0 = cur, v1 = (cur - left) & 255, v2 = (cur - up) & 255;
      const v3 = (cur - ((left + up) >> 1)) & 255;
      const v4 = (cur - paeth(left, up, upLeft)) & 255;
      variants[0][x] = v0; variants[1][x] = v1; variants[2][x] = v2;
      variants[3][x] = v3; variants[4][x] = v4;
      sums[0] += v0 >= 128 ? 256 - v0 : v0;
      sums[1] += v1 >= 128 ? 256 - v1 : v1;
      sums[2] += v2 >= 128 ? 256 - v2 : v2;
      sums[3] += v3 >= 128 ? 256 - v3 : v3;
      sums[4] += v4 >= 128 ? 256 - v4 : v4;
    }
    let ms = 0;
    for (let v = 1; v < 5; v++) if (sums[v] < sums[ms]) ms = v;
    const dst = y * (stride + 1);
    out[dst] = ms;
    out.set(variants[ms], dst + 1);
  }
  return out;
}

// Build all 9 strategy buffers in one pass over rows:
// 0..4 fixed, 5 minsum, 6 min-distinct-adjacent-pairs, 7 brute4 and 8 brute6
// (per-row min deflate size of the single filtered row at level 4 / level 6,
// with the previous 32 KiB of the already-chosen output of that same brute
// pass as dictionary). Two brute levels because neither dominates: level 4
// wins on flat/palette data, level 6 on rich/grey data.
// buildStrategies(data, bpp, w, h, dictBuf?) — if dictBuf is given, the brute
// pass uses dictBuf (a complete earlier brute output) as its dictionary
// source instead of the buffer being built: a second pass that refines the
// first pass's choices with a stable dictionary.
function buildStrategies(data, bpp, w, h, dictBuf) {
  const stride = w * bpp;
  const rowLen = stride + 1;
  const nStrat = 9;
  const bufs = [];
  for (let s = 0; s < nStrat; s++) bufs.push(Buffer.alloc(h * rowLen));
  const variants = [];
  for (let v = 0; v < 5; v++) variants.push(new Uint8Array(stride));
  const scratch = [];
  for (let v = 0; v < 5; v++) scratch.push(Buffer.alloc(rowLen));
  const sums = new Float64Array(5);
  const pairCnt = new Int32Array(5);
  // One seen-set per filter (index v*65536+p): sharing one array across
  // filters with different marks is wrong — a pair seen by filter A would
  // overwrite filter B's mark and be counted again.
  const seen = new Int32Array(65536 * 5);
  let stamp = 1;
  for (let y = 0; y < h; y++) {
    const src = y * stride;
    const prev = y > 0 ? src - stride : -1;
    sums.fill(0);
    pairCnt.fill(0);
    for (let x = 0; x < stride; x++) {
      const cur = data[src + x];
      const left = x >= bpp ? data[src + x - bpp] : 0;
      const up = prev >= 0 ? data[prev + x] : 0;
      const upLeft = prev >= 0 && x >= bpp ? data[prev + x - bpp] : 0;
      const v0 = cur, v1 = (cur - left) & 255, v2 = (cur - up) & 255;
      const v3 = (cur - ((left + up) >> 1)) & 255;
      const v4 = (cur - paeth(left, up, upLeft)) & 255;
      variants[0][x] = v0; variants[1][x] = v1; variants[2][x] = v2;
      variants[3][x] = v3; variants[4][x] = v4;
      sums[0] += v0 >= 128 ? 256 - v0 : v0;
      sums[1] += v1 >= 128 ? 256 - v1 : v1;
      sums[2] += v2 >= 128 ? 256 - v2 : v2;
      sums[3] += v3 >= 128 ? 256 - v3 : v3;
      sums[4] += v4 >= 128 ? 256 - v4 : v4;
      if (x > 0) {
        const p0 = (variants[0][x - 1] << 8) | v0;
        const p1 = (variants[1][x - 1] << 8) | v1;
        const p2 = (variants[2][x - 1] << 8) | v2;
        const p3 = (variants[3][x - 1] << 8) | v3;
        const p4 = (variants[4][x - 1] << 8) | v4;
        if (seen[p0] !== stamp) { seen[p0] = stamp; pairCnt[0]++; }
        if (seen[65536 + p1] !== stamp) { seen[65536 + p1] = stamp; pairCnt[1]++; }
        if (seen[131072 + p2] !== stamp) { seen[131072 + p2] = stamp; pairCnt[2]++; }
        if (seen[196608 + p3] !== stamp) { seen[196608 + p3] = stamp; pairCnt[3]++; }
        if (seen[262144 + p4] !== stamp) { seen[262144 + p4] = stamp; pairCnt[4]++; }
      }
    }
    stamp++;
    let ms = 0, pr = 0;
    for (let v = 1; v < 5; v++) {
      if (sums[v] < sums[ms]) ms = v;
      if (pairCnt[v] < pairCnt[pr]) pr = v;
    }
    // Brute passes with dictionary: previous 32 KiB of each brute buffer
    // itself (dictBuf given: from an earlier complete brute output).
    const dst = y * rowLen;
    let br4 = 0, br4Len = Infinity, br6 = 0, br6Len = Infinity;
    const hasDict = dst > 0;
    const dictSrc4 = dictBuf || bufs[7];
    const dict4 = hasDict ? dictSrc4.subarray(dst - 32768 > 0 ? dst - 32768 : 0, dst) : null;
    const dict6 = hasDict ? bufs[8].subarray(dst - 32768 > 0 ? dst - 32768 : 0, dst) : null;
    for (let v = 0; v < 5; v++) {
      scratch[v][0] = v;
      scratch[v].set(variants[v], 1);
      const len4 = zlib.deflateSync(scratch[v], dict4 !== null ? { level: 4, dictionary: dict4 } : { level: 4 }).length;
      if (len4 < br4Len) { br4Len = len4; br4 = v; }
      const len6 = zlib.deflateSync(scratch[v], dict6 !== null ? { level: 6, dictionary: dict6 } : { level: 6 }).length;
      if (len6 < br6Len) { br6Len = len6; br6 = v; }
    }
    const picks = [0, 1, 2, 3, 4, ms, pr, br4, br6];
    for (let s = 0; s < nStrat; s++) {
      const f = picks[s];
      bufs[s][dst] = f;
      bufs[s].set(variants[f], dst + 1);
    }
  }
  return bufs;
}

// ---------- zlib sweep ----------
const SWEEP = [];
// memLevel 5-7 beats 8-9 on every practice image (smaller hash table changes
// match selection favourably on this structured screenshot data).
// Huffman-only is cheap insurance on flat data.
for (const memLevel of [7, 6, 5]) {
  SWEEP.push({ level: 9, memLevel, strategy: Z.Z_DEFAULT_STRATEGY });
  SWEEP.push({ level: 9, memLevel, strategy: Z.Z_FILTERED });
}
SWEEP.push({ level: 9, memLevel: 9, strategy: Z.Z_HUFFMAN_ONLY });

// ---------- PNG encode ----------
function encodePng(w, h, colorType, palette, trns, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const parts = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
  ];
  if (palette) parts.push(chunk("PLTE", Buffer.from(palette)));
  if (trns && trns.length > 0) parts.push(chunk("tRNS", Buffer.from(trns)));
  parts.push(chunk("IDAT", idat));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// ---------- Per-image solve ----------
function solveImage(rgba, w, h) {
  const { counts, grey, opaque, distinct } = analyze(rgba);
  const npix = w * h;
  const candidates = []; // { bpp, data, colorType, paletteRgb, paletteAlpha, trnsLen, trnsKey }

  // Palette form. Skipped for grey images with many distinct values: the
  // palette index stream is then just a monotone rank remap of the grey
  // values, so it cannot beat the grey form by more than its PLTE overhead
  // (on practice: palette loses by 0.5–4 KB on both grey images). With few
  // distinct values the sparse rank remap can win, so it is kept then.
  const skipPalette = grey && distinct > 64;
  if (distinct <= 256 && !skipPalette) {
    const colors = [];
    for (const [key, count] of counts) {
      colors.push({
        key,
        r: (key >> 24) & 255, g: (key >> 16) & 255, b: (key >> 8) & 255, a: key & 255,
        count,
      });
    }
    const orders = paletteOrderings(colors);
    // Screen orderings cheaply: minsum filter + level-6 deflate, total PNG size.
    const screened = [];
    for (const order of orders) {
      const pal = buildPalette(rgba, colors, order);
      const filt = filterMinsum(pal.data, 1, w, h);
      const idatLen = zlib.deflateSync(filt, { level: 6, memLevel: 8 }).length;
      const overhead = 8 + 25 + (12 + pal.rgb.length) + (pal.trnsLen > 0 ? 12 + pal.trnsLen : 0) + 12 + 12;
      screened.push({ order, pal, size: idatLen + overhead });
    }
    screened.sort((a, b) => a.size - b.size);
    for (const s of screened.slice(0, 2)) {
      candidates.push({
        bpp: 1, data: s.pal.data, colorType: 3,
        paletteRgb: s.pal.rgb, paletteAlpha: s.pal.alpha, trnsLen: s.pal.trnsLen,
      });
    }
  }

  if (grey) {
    if (opaque) {
      const data = new Uint8Array(npix);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j++) data[j] = rgba[i];
      candidates.push({ bpp: 1, data, colorType: 0 });
    } else {
      const key = findTrnsKey(rgba, true);
      if (typeof key === "number") {
        const data = new Uint8Array(npix);
        for (let i = 0, j = 0; i < rgba.length; i += 4, j++) data[j] = rgba[i];
        const trnsKey = Buffer.alloc(2);
        trnsKey.writeUInt16BE(key, 0);
        candidates.push({ bpp: 1, data, colorType: 0, trnsKey });
      } else {
        const data = new Uint8Array(npix * 2);
        for (let i = 0, j = 0; i < rgba.length; i += 4, j += 2) {
          data[j] = rgba[i]; data[j + 1] = rgba[i + 3];
        }
        candidates.push({ bpp: 2, data, colorType: 4 });
      }
    }
  } else if (opaque) {
    const data = new Uint8Array(npix * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2];
    }
    candidates.push({ bpp: 3, data, colorType: 2 });
  } else {
    const key = findTrnsKey(rgba, false);
    if (Array.isArray(key)) {
      const data = new Uint8Array(npix * 3);
      for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
        data[j] = rgba[i]; data[j + 1] = rgba[i + 1]; data[j + 2] = rgba[i + 2];
      }
      const trnsKey = Buffer.alloc(6);
      trnsKey.writeUInt16BE(key[0], 0);
      trnsKey.writeUInt16BE(key[1], 2);
      trnsKey.writeUInt16BE(key[2], 4);
      candidates.push({ bpp: 3, data, colorType: 2, trnsKey });
    } else {
      candidates.push({ bpp: 4, data: rgba, colorType: 6 });
    }
  }

  // Screen every (candidate x strategy) at level 6 / memLevel 8, keep the
  // global top 2 finalists, then sweep them with the full zlib combo list.
  let finalists = [];
  for (const cand of candidates) {
    const overhead =
      8 + 25 +
      (cand.colorType === 3 ? 12 + cand.paletteRgb.length : 0) +
      (cand.colorType === 3 && cand.trnsLen > 0 ? 12 + cand.trnsLen : 0) +
      (cand.trnsKey ? 12 + cand.trnsKey.length : 0) +
      12 + 12;
    const stratBufs = buildStrategies(cand.data, cand.bpp, w, h);
    for (const buf of stratBufs) {
      const len = zlib.deflateSync(buf, { level: 6, memLevel: 8 }).length;
      finalists.push({ cand, buf, total: len + overhead });
    }
    finalists.sort((a, b) => a.total - b.total);
    if (finalists.length > 3) finalists.length = 3;
  }

  let best = null;
  // The 3rd finalist only gets the three combos that ever won on practice
  // (memLevel 6/5 default, 6 filtered); the first two get the full sweep.
  const SWEEP3 = [
    { level: 9, memLevel: 6, strategy: Z.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 5, strategy: Z.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 6, strategy: Z.Z_FILTERED },
  ];
  for (let fi = 0; fi < finalists.length; fi++) {
    const fin = finalists[fi];
    const overhead =
      8 + 25 +
      (fin.cand.colorType === 3 ? 12 + fin.cand.paletteRgb.length : 0) +
      (fin.cand.colorType === 3 && fin.cand.trnsLen > 0 ? 12 + fin.cand.trnsLen : 0) +
      (fin.cand.trnsKey ? 12 + fin.cand.trnsKey.length : 0) +
      12 + 12;
    for (const opts of fi === 2 ? SWEEP3 : SWEEP) {
      const comp = zlib.deflateSync(fin.buf, opts);
      const total = comp.length + overhead;
      if (!best || total < best.total) {
        best = {
          total,
          png: encodePng(
            w, h, fin.cand.colorType,
            fin.cand.colorType === 3 ? fin.cand.paletteRgb : null,
            fin.cand.colorType === 3 ? fin.cand.paletteAlpha.subarray(0, fin.cand.trnsLen)
              : (fin.cand.trnsKey || null),
            comp,
          ),
        };
      }
    }
  }
  return best.png;
}

// ---------- Main ----------
function main() {
  const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const ids = fs.readdirSync(inDir).filter((d) => {
    try { return fs.statSync(path.join(inDir, d)).isDirectory(); } catch { return false; }
  }).sort();
  for (const id of ids) {
    const inFile = path.join(inDir, id, "image.png");
    if (!fs.existsSync(inFile)) continue;
    const { w, h, rgba } = decodePng(fs.readFileSync(inFile));
    const png = solveImage(rgba, w, h);
    const outPath = path.join(outDir, id);
    fs.mkdirSync(outPath, { recursive: true });
    fs.writeFileSync(path.join(outPath, "image.png"), png);
  }
}
main();
