import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

// PNG squeeze optimizer — lossless, deterministic.
// Reads /input/<id>/image.png (or MAKEFUN_INPUT_DIR), writes /output/<id>/image.png.

const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  const crcInput = Buffer.alloc(4 + data.length);
  crcInput.write(type, 0, "ascii");
  data.copy(crcInput, 4);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

type DecodedImage = {
  width: number;
  height: number;
  rgba: Buffer;
};

function bytesPerPixel(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 3) return 1;
  if (colorType === 4) return 2;
  if (colorType === 6) return 4;
  throw new Error("unsupported color type " + colorType);
}

function unfilter(inflated: Buffer, width: number, height: number, bpp: number, rowBytes: number): Buffer {
  const out = Buffer.alloc(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (1 + rowBytes)];
    const rowStart = y * (1 + rowBytes) + 1;
    const outStart = y * rowBytes;
    const prevStart = y > 0 ? (y - 1) * rowBytes : -1;
    for (let i = 0; i < rowBytes; i++) {
      const v = inflated[rowStart + i];
      const left = i >= bpp ? out[outStart + i - bpp] : 0;
      const up = prevStart >= 0 ? out[prevStart + i] : 0;
      const upLeft = i >= bpp && prevStart >= 0 ? out[prevStart + i - bpp] : 0;
      let recon: number;
      if (filter === 0) recon = v;
      else if (filter === 1) recon = (v + left) & 0xff;
      else if (filter === 2) recon = (v + up) & 0xff;
      else if (filter === 3) recon = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) recon = (v + paeth(left, up, upLeft)) & 0xff;
      else throw new Error("bad filter " + filter);
      out[outStart + i] = recon;
    }
  }
  return out;
}

function decodePng(buf: Buffer): DecodedImage {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(sig)) throw new Error("bad PNG signature");
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let plte: Buffer | null = null;
  let trns: Buffer | null = null;
  const idatParts: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") {
      plte = Buffer.from(data);
    } else if (type === "tRNS") {
      trns = Buffer.from(data);
    } else if (type === "IDAT") {
      idatParts.push(Buffer.from(data));
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  if (width === 0 || height === 0) throw new Error("missing IHDR");
  if (interlace !== 0) throw new Error("interlaced input not supported");
  if (bitDepth !== 8) throw new Error("only bit depth 8 supported, got " + bitDepth);
  const idat = Buffer.concat(idatParts);
  const inflated = zlib.inflateSync(idat);
  const bpp = bytesPerPixel(colorType);
  const rowBytes = width * bpp;
  if (inflated.length !== height * (1 + rowBytes)) throw new Error("unexpected inflated length");
  const raw = unfilter(inflated, width, height, bpp, rowBytes);
  const rgba = Buffer.alloc(width * height * 4);
  if (colorType === 6) {
    raw.copy(rgba);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw[i];
      rgba[j + 1] = raw[i + 1];
      rgba[j + 2] = raw[i + 2];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    let key = -1;
    if (trns !== null && trns.length >= 2) key = trns.readUInt16BE(0);
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      const g = raw[i];
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = g === key ? 0 : 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < raw.length; i += 2, j += 4) {
      const g = raw[i];
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = raw[i + 1];
    }
  } else if (colorType === 3) {
    if (plte === null) throw new Error("palette missing");
    for (let i = 0, j = 0; i < raw.length; i++, j += 4) {
      const idx = raw[i];
      rgba[j] = plte[idx * 3];
      rgba[j + 1] = plte[idx * 3 + 1];
      rgba[j + 2] = plte[idx * 3 + 2];
      let a = 255;
      if (trns !== null && idx < trns.length) a = trns[idx];
      rgba[j + 3] = a;
    }
  }
  return { width, height, rgba };
}

type ColourInfo = {
  key: number;
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
};

type Analysis = {
  opaque: boolean;
  grey: boolean;
  colours: ColourInfo[] | null;
};

function analyse(rgba: Buffer): Analysis {
  let opaque = true;
  let grey = true;
  const map = new Map<number, ColourInfo>();
  let over = false;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (a !== 255) opaque = false;
    if (r !== g || g !== b) grey = false;
    if (!over) {
      const key = ((r * 16777216 + g * 65536 + b * 256 + a) >>> 0);
      const ex = map.get(key);
      if (ex !== undefined) {
        ex.count++;
      } else {
        if (map.size >= 257) {
          over = true;
        } else {
          map.set(key, { key, r, g, b, a, count: 1 });
        }
      }
    }
  }
  let colours: ColourInfo[] | null = null;
  if (!over && map.size <= 256) {
    colours = Array.from(map.values());
  }
  return { opaque, grey, colours };
}

// Returns grey value or [r,g,b] of the single fully-transparent value, or null.
function findTrnsKey(rgba: Buffer, grey: boolean): number | number[] | null {
  let keyVal: number | null = null;
  let keyRgb: number[] | null = null;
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
      const r = rgba[i * 4];
      const g = rgba[i * 4 + 1];
      const b = rgba[i * 4 + 2];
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
  } else {
    if (keyRgb === null) return null;
    for (let i = 0; i < n; i++) {
      if (
        rgba[i * 4 + 3] === 255 &&
        rgba[i * 4] === keyRgb[0] &&
        rgba[i * 4 + 1] === keyRgb[1] &&
        rgba[i * 4 + 2] === keyRgb[2]
      ) return null;
    }
    return keyRgb;
  }
}

function luminance(c: ColourInfo): number {
  return 299 * c.r + 587 * c.g + 114 * c.b;
}

type Form = {
  name: string;
  colorType: number;
  bpp: number;
  plte: Buffer | null;
  trns: Buffer | null;
  raw: Buffer;
};

function buildForms(rgba: Buffer, width: number, height: number, an: Analysis): Form[] {
  const forms: Form[] = [];
  const pixels = width * height;

  if (an.colours !== null) {
    const colours = an.colours;
    const orders: ColourInfo[][] = [];
    const byCount = colours.slice().sort((x, y) => {
      if (y.count !== x.count) return y.count - x.count;
      return x.key - y.key;
    });
    orders.push(byCount);
    const byLum = colours.slice().sort((x, y) => {
      const lx = luminance(x);
      const ly = luminance(y);
      if (lx !== ly) return lx - ly;
      if (y.count !== x.count) return y.count - x.count;
      return x.key - y.key;
    });
    orders.push(byLum);
    for (let oi = 0; oi < orders.length; oi++) {
      const ordered = orders[oi];
      // Transparent entries first (stable within each group).
      const trans: ColourInfo[] = [];
      const opaq: ColourInfo[] = [];
      for (const c of ordered) {
        if (c.a !== 255) trans.push(c);
        else opaq.push(c);
      }
      const finalOrder = trans.concat(opaq);
      const plte = Buffer.alloc(finalOrder.length * 3);
      const indexByKey = new Map<number, number>();
      for (let i = 0; i < finalOrder.length; i++) {
        const c = finalOrder[i];
        plte[i * 3] = c.r;
        plte[i * 3 + 1] = c.g;
        plte[i * 3 + 2] = c.b;
        indexByKey.set(c.key, i);
      }
      // tRNS: alphas up to last entry with alpha < 255.
      let lastTrans = -1;
      for (let i = 0; i < finalOrder.length; i++) {
        if (finalOrder[i].a !== 255) lastTrans = i;
      }
      let trns: Buffer | null = null;
      if (lastTrans >= 0) {
        trns = Buffer.alloc(lastTrans + 1);
        for (let i = 0; i <= lastTrans; i++) trns[i] = finalOrder[i].a;
      }
      const raw = Buffer.alloc(pixels);
      for (let i = 0; i < pixels; i++) {
        const r = rgba[i * 4];
        const g = rgba[i * 4 + 1];
        const b = rgba[i * 4 + 2];
        const a = rgba[i * 4 + 3];
        const key = ((r * 16777216 + g * 65536 + b * 256 + a) >>> 0);
        const idx = indexByKey.get(key);
        raw[i] = idx === undefined ? 0 : idx;
      }
      forms.push({
        name: oi === 0 ? "pal-count" : "pal-lum",
        colorType: 3,
        bpp: 1,
        plte,
        trns,
        raw,
      });
    }
  }

  if (an.grey) {
    if (an.opaque) {
      const raw = Buffer.alloc(pixels);
      for (let i = 0; i < pixels; i++) raw[i] = rgba[i * 4];
      forms.push({ name: "grey", colorType: 0, bpp: 1, plte: null, trns: null, raw });
    } else {
      const key = findTrnsKey(rgba, true);
      if (typeof key === "number") {
        const raw = Buffer.alloc(pixels);
        for (let i = 0; i < pixels; i++) raw[i] = rgba[i * 4];
        const trns = Buffer.alloc(2);
        trns.writeUInt16BE(key, 0);
        forms.push({ name: "grey-trns", colorType: 0, bpp: 1, plte: null, trns, raw });
      } else {
        const raw = Buffer.alloc(pixels * 2);
        for (let i = 0; i < pixels; i++) {
          raw[i * 2] = rgba[i * 4];
          raw[i * 2 + 1] = rgba[i * 4 + 3];
        }
        forms.push({ name: "grey-alpha", colorType: 4, bpp: 2, plte: null, trns: null, raw });
      }
    }
  } else {
    if (an.opaque) {
      const raw = Buffer.alloc(pixels * 3);
      for (let i = 0; i < pixels; i++) {
        raw[i * 3] = rgba[i * 4];
        raw[i * 3 + 1] = rgba[i * 4 + 1];
        raw[i * 3 + 2] = rgba[i * 4 + 2];
      }
      forms.push({ name: "rgb", colorType: 2, bpp: 3, plte: null, trns: null, raw });
    } else {
      const key = findTrnsKey(rgba, false);
      if (Array.isArray(key)) {
        const raw = Buffer.alloc(pixels * 3);
        for (let i = 0; i < pixels; i++) {
          raw[i * 3] = rgba[i * 4];
          raw[i * 3 + 1] = rgba[i * 4 + 1];
          raw[i * 3 + 2] = rgba[i * 4 + 2];
        }
        const trns = Buffer.alloc(6);
        trns.writeUInt16BE(key[0], 0);
        trns.writeUInt16BE(key[1], 2);
        trns.writeUInt16BE(key[2], 4);
        forms.push({ name: "rgb-trns", colorType: 2, bpp: 3, plte: null, trns, raw });
      } else {
        forms.push({ name: "rgba", colorType: 6, bpp: 4, plte: null, trns: null, raw: Buffer.from(rgba) });
      }
    }
  }

  return forms;
}

function filterRowInto(
  raw: Buffer,
  rawOff: number,
  prevOff: number,
  rowBytes: number,
  bpp: number,
  filter: number,
  out: Buffer,
  outOff: number,
): void {
  for (let i = 0; i < rowBytes; i++) {
    const v = raw[rawOff + i];
    const left = i >= bpp ? raw[rawOff + i - bpp] : 0;
    const up = prevOff >= 0 ? raw[prevOff + i] : 0;
    const upLeft = i >= bpp && prevOff >= 0 ? raw[prevOff + i - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = (left + up) >> 1;
    else if (filter === 4) pred = paeth(left, up, upLeft);
    out[outOff + i] = (v - pred) & 0xff;
  }
}

function rowMinSum(filtered: Buffer, off: number, len: number): number {
  let s = 0;
  for (let i = 0; i < len; i++) {
    const b = filtered[off + i];
    s += b > 127 ? 256 - b : b;
  }
  return s;
}

function rowDistinctPairs(filtered: Buffer, off: number, len: number): number {
  if (len < 2) return 0;
  const seen = new Set<number>();
  for (let i = 0; i + 1 < len; i++) {
    seen.add((filtered[off + i] << 8) | filtered[off + i + 1]);
  }
  return seen.size;
}

type FilterChoice = {
  kind: string;
  filter: number;
};

const CHOICES: FilterChoice[] = [
  { kind: "fixed", filter: 0 },
  { kind: "fixed", filter: 1 },
  { kind: "fixed", filter: 2 },
  { kind: "fixed", filter: 3 },
  { kind: "fixed", filter: 4 },
  { kind: "minsum", filter: -1 },
  { kind: "pairs", filter: -1 },
  { kind: "brute", filter: -1 },
];

function applyFilterChoice(form: Form, width: number, height: number, choice: FilterChoice): Buffer {
  const rowBytes = width * form.bpp;
  const stride = 1 + rowBytes;
  const out = Buffer.alloc(height * stride);
  const raw = form.raw;
  const bpp = form.bpp;
  if (choice.kind === "fixed") {
    for (let y = 0; y < height; y++) {
      const pos = y * stride;
      out[pos] = choice.filter;
      const rawOff = y * rowBytes;
      const prevOff = y > 0 ? (y - 1) * rowBytes : -1;
      filterRowInto(raw, rawOff, prevOff, rowBytes, bpp, choice.filter, out, pos + 1);
    }
    return out;
  }
  // Per-row adaptive choices need candidate buffers.
  const cands: Buffer[] = [];
  for (let f = 0; f < 5; f++) cands.push(Buffer.alloc(rowBytes));
  const trial = Buffer.alloc(1 + rowBytes);
  for (let y = 0; y < height; y++) {
    const pos = y * stride;
    const rawOff = y * rowBytes;
    const prevOff = y > 0 ? (y - 1) * rowBytes : -1;
    for (let f = 0; f < 5; f++) {
      filterRowInto(raw, rawOff, prevOff, rowBytes, bpp, f, cands[f], 0);
    }
    let best = 0;
    if (choice.kind === "minsum") {
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        const s = rowMinSum(cands[f], 0, rowBytes);
        if (s < bestScore) {
          bestScore = s;
          best = f;
        }
      }
    } else if (choice.kind === "pairs") {
      let bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        const s = rowDistinctPairs(cands[f], 0, rowBytes);
        if (s < bestScore) {
          bestScore = s;
          best = f;
        }
      }
    } else if (choice.kind === "brute") {
      let bestSize = Infinity;
      const dictStart = pos - 32768 > 0 ? pos - 32768 : 0;
      const hasDict = pos > 0;
      const dict = hasDict ? out.subarray(dictStart, pos) : null;
      for (let f = 0; f < 5; f++) {
        trial[0] = f;
        cands[f].copy(trial, 1);
        let comp: Buffer;
        if (dict !== null) {
          comp = zlib.deflateSync(trial, { level: 4, dictionary: dict });
        } else {
          comp = zlib.deflateSync(trial, { level: 4 });
        }
        if (comp.length < bestSize) {
          bestSize = comp.length;
          best = f;
        }
      }
    } else {
      best = 0;
    }
    out[pos] = best;
    cands[best].copy(out, pos + 1);
  }
  return out;
}

function encodePng(form: Form, width: number, height: number, compressed: Buffer): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = form.colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const parts: Buffer[] = [];
  parts.push(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  parts.push(makeChunk("IHDR", ihdr));
  if (form.plte !== null) parts.push(makeChunk("PLTE", form.plte));
  if (form.trns !== null) parts.push(makeChunk("tRNS", form.trns));
  parts.push(makeChunk("IDAT", compressed));
  parts.push(makeChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function processOne(inputPath: string, outputPath: string): void {
  const inputBuf = fs.readFileSync(inputPath);
  const dec = decodePng(inputBuf);
  const width = dec.width;
  const height = dec.height;
  const an = analyse(dec.rgba);
  const forms = buildForms(dec.rgba, width, height, an);

  // Keep the two best screened candidates: the level-6 winner is not always
  // the level-9 winner, so re-encode both with the final settings.
  let finalists: Array<{ form: Form; filtered: Buffer; total: number }> = [];
  for (const form of forms) {
    const overhead =
      (form.plte !== null ? 12 + form.plte.length : 0) +
      (form.trns !== null ? 12 + form.trns.length : 0);
    for (const choice of CHOICES) {
      const filtered = applyFilterChoice(form, width, height, choice);
      const comp = zlib.deflateSync(filtered, { level: 6, memLevel: 8 });
      const total = comp.length + overhead;
      finalists.push({ form, filtered, total });
      finalists.sort((a, b) => a.total - b.total);
      if (finalists.length > 2) finalists.length = 2;
    }
  }
  if (finalists.length === 0) throw new Error("no candidate");

  // Final re-encode: best of several zlib settings.
  const combos: Array<{ level: number; memLevel: number; strategy: number }> = [];
  const levels: Array<[number, number]> = [
    [9, 9],
    [9, 8],
    [8, 9],
    [6, 9],
    [6, 8],
  ];
  const strategies: number[] = [
    (zlib.constants as unknown as Record<string, number>).Z_DEFAULT_STRATEGY,
    (zlib.constants as unknown as Record<string, number>).Z_FILTERED,
  ];
  for (const lv of levels) {
    for (const st of strategies) {
      combos.push({ level: lv[0], memLevel: lv[1], strategy: st });
    }
  }
  // Huffman-only at level 9 can win on flat/palette data.
  combos.push({
    level: 9,
    memLevel: 9,
    strategy: (zlib.constants as unknown as Record<string, number>).Z_HUFFMAN_ONLY,
  });
  let bestComp: Buffer | null = null;
  let bestFinalForm: Form = finalists[0].form;
  for (const fin of finalists) {
    for (const c of combos) {
      const comp = zlib.deflateSync(fin.filtered, { level: c.level, memLevel: c.memLevel, strategy: c.strategy });
      if (bestComp === null || comp.length < bestComp.length) {
        bestComp = comp;
        bestFinalForm = fin.form;
      }
    }
  }
  if (bestComp === null) throw new Error("no compressed output");
  const png = encodePng(bestFinalForm, width, height, bestComp);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, png);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR !== undefined && process.env.MAKEFUN_INPUT_DIR !== "" ? process.env.MAKEFUN_INPUT_DIR : "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR !== undefined && process.env.MAKEFUN_OUTPUT_DIR !== "" ? process.env.MAKEFUN_OUTPUT_DIR : "/output";
  const entries = fs.readdirSync(inputDir, { withFileTypes: true });
  const ids: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const p = path.join(inputDir, e.name, "image.png");
    if (fs.existsSync(p)) ids.push(e.name);
  }
  ids.sort();
  for (const id of ids) {
    processOne(path.join(inputDir, id, "image.png"), path.join(outputDir, id, "image.png"));
  }
}

main();
