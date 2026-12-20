// A small TIFF directory reader: classic TIFF, BigTIFF and the 64-bit variant
// Hamamatsu uses for NDPI files over 4 GB. It reads directories and tag values
// only. Pixels are geotiff.js's job.

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8, 17: 8, 18: 8 };
const MAX_VALUE_BYTES = 64 * 1024 * 1024;

export const TAG = {
  NewSubfileType: 254,
  ImageWidth: 256,
  ImageLength: 257,
  BitsPerSample: 258,
  Compression: 259,
  Photometric: 262,
  ImageDescription: 270,
  Make: 271,
  Model: 272,
  StripOffsets: 273,
  SamplesPerPixel: 277,
  RowsPerStrip: 278,
  StripByteCounts: 279,
  XResolution: 282,
  YResolution: 283,
  PlanarConfig: 284,
  ResolutionUnit: 296,
  Software: 305,
  TileWidth: 322,
  TileLength: 323,
  TileOffsets: 324,
  TileByteCounts: 325,
  SubIFDs: 330,
  SampleFormat: 339,
  JPEGTables: 347,
  XMP: 700,
  GeoKeyDirectory: 34735,
  NdpiFormat: 65420,
  NdpiSourceLens: 65421,
  NdpiFocalPlane: 65424,
};

export class TiffError extends Error {
  constructor(message, kind = 'corrupt') {
    super(message);
    this.name = 'TiffError';
    this.kind = kind; // 'corrupt' | 'truncated'
  }
}

async function readView(source, offset, length) {
  if (source.size !== undefined && offset + length > source.size) {
    throw new TiffError(
      `The file refers to byte ${offset + length}, but it is only ${source.size} bytes long`,
      'truncated',
    );
  }
  const bytes = await source.read(offset, length);
  if (bytes.length < length) {
    throw new TiffError(`The file ends before byte ${offset + length}`, 'truncated');
  }
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function u64(view, at, le) {
  const value = view.getBigUint64(at, le);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TiffError('An offset in the file is larger than any real file');
  }
  return Number(value);
}

function readScalar(view, at, type, le) {
  switch (type) {
    case 1: case 2: case 7: return view.getUint8(at);
    case 3: return view.getUint16(at, le);
    case 4: case 13: return view.getUint32(at, le);
    case 5: return view.getUint32(at, le) / view.getUint32(at + 4, le);
    case 6: return view.getInt8(at);
    case 8: return view.getInt16(at, le);
    case 9: return view.getInt32(at, le);
    case 10: return view.getInt32(at, le) / view.getInt32(at + 4, le);
    case 11: return view.getFloat32(at, le);
    case 12: return view.getFloat64(at, le);
    case 16: case 18: return u64(view, at, le);
    case 17: return Number(view.getBigInt64(at, le));
    default: return undefined;
  }
}

export class Ifd {
  constructor(tiff, offset, entries, next) {
    this.tiff = tiff;
    this.offset = offset;
    this.entries = entries; // tag -> { type, count, inline?: DataView, offset? }
    this.next = next;
  }

  has(tag) {
    return this.entries.has(tag);
  }

  count(tag) {
    return this.entries.get(tag)?.count ?? 0;
  }

  /** Values [from, to) of a tag, or undefined when the tag is missing. */
  async values(tag, from = 0, to = Infinity) {
    const entry = this.entries.get(tag);
    if (!entry) return undefined;
    if (entry.wide !== undefined) return [entry.wide];
    const size = TYPE_SIZE[entry.type];
    if (!size) return undefined;
    to = Math.min(to, entry.count);
    const bytes = (to - from) * size;
    if (bytes <= 0) return [];
    if (bytes > MAX_VALUE_BYTES) throw new TiffError(`Tag ${tag} claims ${bytes} bytes of values`);
    const view = entry.inline
      ? new DataView(entry.inline.buffer, entry.inline.byteOffset + from * size, bytes)
      : await readView(this.tiff.source, entry.offset + from * size, bytes);
    const out = new Array(to - from);
    for (let i = 0; i < out.length; i++) {
      out[i] = readScalar(view, i * size, entry.type, this.tiff.littleEndian);
    }
    return out;
  }

  async number(tag, fallback) {
    const value = (await this.values(tag, 0, 1))?.[0];
    return value === undefined ? fallback : value;
  }

  async text(tag) {
    const entry = this.entries.get(tag);
    if (!entry || !entry.count) return undefined;
    if (entry.count > MAX_VALUE_BYTES) throw new TiffError(`Tag ${tag} claims ${entry.count} bytes of text`);
    const view = entry.inline
      ? new DataView(entry.inline.buffer, entry.inline.byteOffset, entry.count)
      : await readView(this.tiff.source, entry.offset, entry.count);
    const text = new TextDecoder().decode(view);
    const end = text.indexOf('\0');
    return end < 0 ? text : text.slice(0, end);
  }
}

export class Tiff {
  constructor(source, { littleEndian, big, ndpi64, first }) {
    this.source = source;
    this.littleEndian = littleEndian;
    this.big = big;
    this.ndpi64 = ndpi64;
    this.first = first;
  }

  /** Returns undefined when the bytes aren't a TIFF. */
  static async open(source) {
    const head = await source.read(0, 16);
    if (head.length < 8) return undefined;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const order = view.getUint16(0);
    if (order !== 0x4949 && order !== 0x4d4d) return undefined;
    const littleEndian = order === 0x4949;
    const magic = view.getUint16(2, littleEndian);
    if (magic === 43) {
      if (head.length < 16) throw new TiffError('The file ends inside its header', 'truncated');
      return new Tiff(source, { littleEndian, big: true, ndpi64: false, first: u64(view, 8, littleEndian) });
    }
    if (magic !== 42) return undefined;

    const classic = new Tiff(source, {
      littleEndian, big: false, ndpi64: false, first: view.getUint32(4, littleEndian),
    });
    // NDPI keeps the classic magic number but stores 64-bit offsets. A normal
    // TIFF may have anything in bytes 8-11, so accept the wide reading only if
    // the directory it points at carries Hamamatsu's own tag.
    if (littleEndian && head.length >= 12) {
      const wide = Number(view.getBigUint64(4, true));
      if (source.size === undefined || wide < source.size) {
        const ndpi = new Tiff(source, { littleEndian, big: false, ndpi64: true, first: wide });
        try {
          const ifd = await ndpi.readIfd(wide);
          if (ifd.has(TAG.NdpiFormat)) return ndpi;
        } catch {
          // Not NDPI: fall through to the classic reading, which reports its own errors.
        }
      }
    }
    return classic;
  }

  async readIfd(offset) {
    const { littleEndian: le, source, big, ndpi64 } = this;
    const countSize = big ? 8 : 2;
    const countView = await readView(source, offset, countSize);
    const count = big ? u64(countView, 0, le) : countView.getUint16(0, le);
    if (count === 0 || count > 4096) {
      throw new TiffError(`The image directory at byte ${offset} claims ${count} tags`);
    }
    const entrySize = big ? 20 : 12;
    const nextSize = big || ndpi64 ? 8 : 4;
    const table = count * entrySize;
    const view = await readView(source, offset + countSize, table + nextSize + (ndpi64 ? count * 4 : 0));
    const entries = new Map();
    for (let i = 0; i < count; i++) {
      const at = i * entrySize;
      const tag = view.getUint16(at, le);
      const type = view.getUint16(at + 2, le);
      const n = big ? u64(view, at + 4, le) : view.getUint32(at + 4, le);
      const valueAt = at + (big ? 12 : 8);
      const high = ndpi64 ? view.getUint32(table + nextSize + i * 4, le) : 0;
      const entry = { type, count: n };
      if ((TYPE_SIZE[type] ?? 1) * n <= (big ? 8 : 4)) {
        entry.inline = new DataView(view.buffer, view.byteOffset + valueAt, big ? 8 : 4);
        if (high && type === 4 && n === 1) entry.wide = high * 2 ** 32 + view.getUint32(valueAt, le);
      } else {
        entry.offset = big ? u64(view, valueAt, le) : high * 2 ** 32 + view.getUint32(valueAt, le);
      }
      entries.set(tag, entry);
    }
    const next = nextSize === 8 ? u64(view, table, le) : view.getUint32(table, le);
    return new Ifd(this, offset, entries, next);
  }

  /** Follows the main chain. `more` is true when it stopped at `limit`. */
  async chain(limit) {
    const ifds = [];
    const seen = new Set();
    let offset = this.first;
    let error;
    while (offset !== 0 && ifds.length < limit) {
      if (seen.has(offset)) {
        error = new TiffError('The list of images in the file loops back on itself');
        break;
      }
      seen.add(offset);
      try {
        const ifd = await this.readIfd(offset);
        ifds.push(ifd);
        offset = ifd.next;
      } catch (cause) {
        if (ifds.length === 0 || !(cause instanceof TiffError)) throw cause;
        error = cause; // keep what was readable
        break;
      }
    }
    return { ifds, more: offset !== 0 && !error, error };
  }
}
