// A small picture of the lowest pyramid level, to show that the pixels decode.

import { addDecoder, GeoTIFF, GeoTIFFImage } from 'geotiff';
import { registerJpeg2000 } from 'geotiff-jpeg2000';
import * as zarr from 'zarrita';
import { TAG } from './tiff.js';

const MAX_PIXELS = 8_000_000;
const MAX_CHANNELS = 4;
const COLOURS = ['#4d7cff', '#36d399', '#ff5c5c', '#ffd43b'];

export class NoPreview extends Error {
  name = 'NoPreview';
}

let registered = false;
export function setUpDecoders(options) {
  if (!registered) registerJpeg2000(addDecoder, options);
  registered = true;
}

function pickLevel(levels) {
  // The smallest level can be a speck, so take the first one worth looking at.
  const fits = levels.filter((l) => l.width * l.height <= MAX_PIXELS);
  const level = [...fits].reverse().find((l) => Math.max(l.width, l.height) >= 400) ?? fits[0];
  if (!level) {
    const { width, height } = levels[levels.length - 1];
    throw new NoPreview(`The smallest level is ${width} × ${height}, too large to load just for a preview.`);
  }
  return level;
}

export async function previewTiff(report) {
  const level = pickLevel(report.levels);
  if (report.format === 'Hamamatsu NDPI') return previewWholeJpeg(level);

  const source = report.source.source;
  const tiff = await GeoTIFF.fromSource({
    fileSize: source.size ?? null,
    fetch: (slices) => Promise.all(slices.map(async ({ offset, length }) => {
      const bytes = await source.read(offset, length);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    })),
  });
  const open = async (offset) =>
    new GeoTIFFImage(await tiff.parser.parseFileDirectoryAt(offset), tiff.littleEndian, false, tiff.source);

  if (level.samples >= 3 && report.rgb && level.bits === 8) {
    const image = await open(level.ifd.offset);
    // geotiff.js's JPEG decoder already turns YCbCr into RGB; asking it for
    // readRGB() would convert a second time.
    const direct = level.compression === 7 || level.photometric === 2;
    const data = direct
      ? await image.readRasters({ interleave: true, samples: [0, 1, 2] })
      : await image.readRGB({ interleave: true });
    return { level, width: level.width, height: level.height, rgba: fromRgb(data) };
  }

  const planes = await planeOffsets(report, level);
  const rasters = [];
  if (level.samples > 1) {
    const image = await open(level.ifd.offset);
    const samples = Array.from({ length: Math.min(level.samples, MAX_CHANNELS) }, (_, i) => i);
    rasters.push(...await image.readRasters({ samples }));
  } else {
    for (const offset of planes) rasters.push((await (await open(offset)).readRasters())[0]);
  }
  return {
    level, width: level.width, height: level.height, rgba: blend(rasters, report.channels), channels: rasters.length,
  };
}

/** Directory offsets of the same level for the first few channels. */
async function planeOffsets(report, level) {
  const index = report.levels.indexOf(level);
  const { ome } = report;
  if (!ome || ome.files || ome.sizeC < 2 || (report.pyramidStyle !== 'subifd' && index > 0)) return [level.ifd.offset];
  const sizes = { C: ome.sizeC, Z: ome.sizeZ, T: ome.sizeT };
  let stride = 1;
  for (const axis of ome.order.slice(2)) {
    if (axis === 'C') break;
    stride *= sizes[axis] ?? 1;
  }
  const offsets = [];
  let offset = report.source.first;
  for (let i = 0; offset && offsets.length < Math.min(ome.sizeC, MAX_CHANNELS); i++) {
    const ifd = await report.source.readIfd(offset);
    if (i % stride === 0) {
      const own = index === 0 ? ifd.offset : (await ifd.values(TAG.SubIFDs))?.[index - 1];
      if (!own) break;
      offsets.push(own);
    }
    offset = ifd.next;
  }
  return offsets;
}

/** NDPI levels are ordinary JPEG files inside the TIFF, if they're small enough. */
async function previewWholeJpeg(level) {
  const [offset] = await level.ifd.values(TAG.StripOffsets);
  const [length] = await level.ifd.values(TAG.StripByteCounts);
  const bytes = await level.ifd.tiff.source.read(offset, length);
  const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  return { level, width: bitmap.width, height: bitmap.height, bitmap };
}

export async function previewZarr(report) {
  const level = pickLevel(report.levels);
  const path = report.imagePath ? `${report.imagePath}/${level.path}` : level.path;
  const store = new zarr.FetchStore(report.url);
  const array = await zarr.open(zarr.root(store).resolve(path), { kind: 'array' });
  const axes = report.axes.map((axis) => axis.name);
  const c = report.axes.findIndex((axis) => axis.type === 'channel' || axis.name === 'c');
  const count = c < 0 ? 1 : Math.min(array.shape[c], MAX_CHANNELS);
  const rasters = await Promise.all(Array.from({ length: count }, async (_, channel) => {
    const selection = axes.map((name, i) => {
      if (name === 'x' || name === 'y') return null;
      if (i === c) return channel;
      return name === 'z' ? Math.floor(array.shape[i] / 2) : 0;
    });
    const { data, stride, shape } = await zarr.get(array, selection);
    if (axes.indexOf('y') < axes.indexOf('x') && stride[1] === 1) return data;
    throw new NoPreview(`Axis order ${axes.join('')} (${shape.join(' × ')}) isn't drawn here.`);
  }));
  const rgb = count === 3 && array.dtype === 'uint8' && !report.channels;
  return {
    level, width: level.width, height: level.height, rgba: blend(rasters, rgb ? [{ colour: '#ff0000' }, { colour: '#00ff00' }, { colour: '#0000ff' }] : report.channels, rgb), channels: count,
  };
}

function fromRgb(rgb) {
  const rgba = new Uint8ClampedArray((rgb.length / 3) * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i];
    rgba[j + 1] = rgb[i + 1];
    rgba[j + 2] = rgb[i + 2];
    rgba[j + 3] = 255;
  }
  return rgba;
}

/** Stretches each channel between its 1st and 99.8th percentile and adds them up. */
export function blend(rasters, channels, raw = false) {
  const n = rasters[0].length;
  const sum = new Float32Array(n * 3);
  rasters.forEach((raster, i) => {
    const [low, high] = raw ? [0, 255] : stretch(raster);
    const only = rasters.length === 1;
    const colour = only ? '#ffffff' : channels?.[i]?.colour ?? COLOURS[i];
    const rgb = [1, 3, 5].map((at) => parseInt(colour.slice(at, at + 2), 16));
    for (let p = 0; p < n; p++) {
      const value = Math.min(1, Math.max(0, (Number(raster[p]) - low) / (high - low)));
      sum[p * 3] += value * rgb[0];
      sum[p * 3 + 1] += value * rgb[1];
      sum[p * 3 + 2] += value * rgb[2];
    }
  });
  return fromRgb(sum);
}

function stretch(raster) {
  const step = Math.max(1, Math.floor(raster.length / 50_000));
  const sample = [];
  for (let i = 0; i < raster.length; i += step) {
    const value = Number(raster[i]);
    if (Number.isFinite(value)) sample.push(value);
  }
  sample.sort((a, b) => a - b);
  const low = sample[Math.floor(sample.length * 0.01)] ?? 0;
  const high = sample[Math.floor((sample.length - 1) * 0.998)] ?? 1;
  return high > low ? [low, high] : [low, low + 1];
}
