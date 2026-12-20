// Turns TIFF directories into a description of the slide: its format, pyramid,
// channels and pixel size, plus anything wrong with the file.

import { TAG, Tiff, TiffError } from './tiff.js';
import { elements } from './xml.js';

const MAX_IFDS = 200;

export const COMPRESSION = {
  1: 'None', 2: 'CCITT RLE', 3: 'CCITT G3', 4: 'CCITT G4', 5: 'LZW', 6: 'JPEG (old style)',
  7: 'JPEG', 8: 'Deflate', 32773: 'PackBits', 32946: 'Deflate', 33003: 'JPEG 2000 (Aperio YCbCr)',
  33005: 'JPEG 2000 (Aperio RGB)', 33007: 'JPEG (Alt)', 34712: 'JPEG 2000', 34887: 'LERC',
  34892: 'Lossy JPEG', 34925: 'LZMA', 34933: 'PNG', 34934: 'JPEG XR', 22610: 'JPEG XR (NDPI)',
  50000: 'Zstandard', 50001: 'WebP', 50002: 'JPEG XL', 52546: 'JPEG XL',
};

const SAMPLE_FORMAT = { 1: 'uint', 2: 'int', 3: 'float', 5: 'complex int', 6: 'complex' };

const TO_MICROMETRES = {
  m: 1e6, dm: 1e5, cm: 1e4, mm: 1e3, 'µm': 1, 'μm': 1, um: 1, micron: 1, microns: 1, micrometer: 1,
  micrometre: 1, nm: 1e-3, 'Å': 1e-4, pm: 1e-6, in: 25400, inch: 25400,
};

export const toMicrometres = (value, unit) => {
  const factor = TO_MICROMETRES[unit];
  return Number.isFinite(value) && value > 0 && factor ? value * factor : undefined;
};

async function describeIfd(ifd, index) {
  const width = await ifd.number(TAG.ImageWidth);
  const height = await ifd.number(TAG.ImageLength);
  if (!width || !height) throw new TiffError(`Image ${index} has no width or height`);
  const tiled = ifd.has(TAG.TileWidth);
  const compression = await ifd.number(TAG.Compression, 1);
  const bits = await ifd.number(TAG.BitsPerSample, 1);
  const format = SAMPLE_FORMAT[await ifd.number(TAG.SampleFormat, 1)] ?? 'unknown';
  return {
    index,
    ifd,
    width,
    height,
    tiled,
    tileWidth: tiled ? await ifd.number(TAG.TileWidth) : width,
    tileHeight: tiled
      ? await ifd.number(TAG.TileLength)
      : Math.min(height, await ifd.number(TAG.RowsPerStrip, height)),
    compression,
    compressionName: COMPRESSION[compression] ?? `Unknown (${compression})`,
    bits,
    pixelType: `${format}${bits}`,
    samples: await ifd.number(TAG.SamplesPerPixel, 1),
    photometric: await ifd.number(TAG.Photometric),
    planar: (await ifd.number(TAG.PlanarConfig, 1)) === 2,
    reduced: ((await ifd.number(TAG.NewSubfileType, 0)) & 1) === 1,
  };
}

/**
 * Is `small` the same picture as `big` at a lower resolution? Some scanners pad
 * each level to whole tiles, which shifts the proportions, so tiled images get
 * more slack than the untiled ones, which are mostly labels and overviews.
 */
function isReduction(big, small) {
  if (small.width >= big.width || small.height >= big.height) return false;
  const expected = (big.height * small.width) / big.width;
  return Math.abs(small.height - expected) <= Math.max(2, expected * (small.tiled ? 0.05 : 0.02));
}

/**
 * Splits a flat list of images into one pyramid and everything else. Levels
 * aren't always stored largest first, and an untiled thumbnail can have the
 * same shape as the slide, so it only counts when the base is untiled too.
 */
function stackPyramid(images, base, accept = (image) => image.tiled || !base.tiled) {
  const levels = [base];
  const candidates = images
    .filter((image) => image !== base && accept(image) && isReduction(base, image))
    .sort((a, b) => b.width - a.width);
  for (const image of candidates) {
    if (image.width < levels[levels.length - 1].width) levels.push(image);
  }
  return { levels, others: images.filter((image) => !levels.includes(image)) };
}

const largest = (images) =>
  images.reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));

const pageDescription = (image) => image.ifd.text(TAG.ImageDescription).then((t) => t ?? '');

// ---- pixel size --------------------------------------------------------

async function resolutionTag(ifd) {
  const x = await ifd.number(TAG.XResolution);
  if (!(x > 0) || !Number.isFinite(x)) return undefined;
  const unit = await ifd.number(TAG.ResolutionUnit, 2);
  if (unit !== 2 && unit !== 3) return undefined;
  const y = (await ifd.number(TAG.YResolution)) || x;
  const scale = unit === 3 ? 1e4 : 25400;
  return { x: scale / x, y: scale / y, source: 'TIFF XResolution tag', dpi: unit === 3 ? x * 2.54 : x };
}

/** 72 or 300 dpi is how big to print the picture, not how big the tissue was. */
const isPrintResolution = (resolution) => resolution.dpi <= 1200;

function settlePixelSize(report, stated, tag) {
  if (stated) {
    report.pixelSize = stated;
    if (tag && !isPrintResolution(tag) && Math.abs(tag.x / stated.x - 1) > 0.05) {
      report.notes.push({
        id: 'pixel-size-conflict',
        text: `Two pixel sizes in one file: ${stated.source} says ${round(stated.x)} µm, the TIFF resolution tag says ${round(tag.x)} µm. Programs may pick different ones.`,
      });
    }
  } else if (tag && !isPrintResolution(tag)) {
    report.pixelSize = tag;
  } else {
    report.pixelSize = undefined;
    report.notes.push({
      id: 'no-pixel-size',
      text: tag
        ? `No pixel size. The only resolution in the file is ${round(tag.dpi)} dpi, which is a print setting, so measurements and scale bars need the real value typed in.`
        : 'No pixel size in the file, so measurements and scale bars need the real value typed in.',
    });
  }
}

export const round = (n) => Number(n.toPrecision(4));

// ---- formats -----------------------------------------------------------

async function readAperio(images, description, report) {
  report.format = 'Aperio SVS';
  const { levels, others } = stackPyramid(images, images[0], (image) => image.tiled);
  const mpp = Number(/\bMPP\s*=\s*([\d.]+)/i.exec(description)?.[1]);
  const magnification = Number(/\bAppMag\s*=\s*([\d.]+)/i.exec(description)?.[1]);
  if (magnification) report.magnification = magnification;
  return {
    levels,
    others,
    stated: mpp > 0 ? { x: mpp, y: mpp, source: 'MPP in the Aperio description' } : undefined,
  };
}

async function readNdpi(images, report) {
  report.format = 'Hamamatsu NDPI';
  const tissue = [];
  const others = [];
  for (const image of images) {
    const lens = await image.ifd.number(TAG.NdpiSourceLens, 0);
    const focus = await image.ifd.number(TAG.NdpiFocalPlane, 0);
    if (lens > 0 && focus === 0) tissue.push(image);
    else others.push(image);
    if (image === images[0] && lens > 0) report.magnification = lens;
  }
  const base = largest(tissue.length ? tissue : images);
  const { levels, others: extra } = stackPyramid(tissue.length ? tissue : images, base);
  if (report.source.source.size > 2 ** 32) {
    report.notes.push({ id: 'ndpi64', text: 'Over 4 GB, so it uses Hamamatsu\'s own 64-bit offsets, which ordinary TIFF readers misread.' });
  }
  const tag = await resolutionTag(base.ifd);
  return { levels, others: [...others, ...extra], stated: tag && !isPrintResolution(tag) ? tag : undefined };
}

async function readLeica(images, xml, report) {
  report.format = 'Leica SCN';
  const entries = elements(xml, 'image').map(({ inner }) => {
    const pixels = elements(inner, 'pixels')[0];
    const view = elements(inner, 'view')[0]?.attrs ?? {};
    const dimensions = elements(pixels?.inner ?? '', 'dimension').map(({ attrs }) => attrs);
    return {
      dimensions,
      channels: new Set(dimensions.map((d) => d.c ?? '0')).size,
      nanometres: Number(view.sizeX),
      pixels: Number(pixels?.attrs.sizeX),
      magnification: Number(elements(inner, 'objective')[0]?.inner),
    };
  }).filter((entry) => entry.dimensions.length && entry.pixels > 0 && entry.nanometres > 0);
  if (!entries.length) return stackPyramid(images, largest(images), (image) => image.tiled);

  const scale = (entry) => entry.nanometres / entry.pixels;
  const finest = Math.min(...entries.map(scale));
  const scans = entries.filter((entry) => scale(entry) < finest * 1.1);
  const main = scans.reduce((a, b) => (b.pixels > a.pixels ? b : a));
  const own = new Set();
  const levels = main.dimensions
    .filter((d) => (d.c ?? '0') === '0' && (d.z ?? '0') === '0')
    .sort((a, b) => Number(a.r ?? 0) - Number(b.r ?? 0))
    .map((d) => images[Number(d.ifd)])
    .filter(Boolean);
  if (!levels.length) return stackPyramid(images, largest(images), (image) => image.tiled);
  for (const d of main.dimensions) own.add(Number(d.ifd));
  if (scans.length > 1) {
    report.notes.push({ id: 'several-regions', text: `${scans.length} scanned regions are stored separately. The table below describes the largest.` });
  }
  if (main.magnification) report.magnification = main.magnification;
  if (main.channels > 1) report.channelCount = main.channels;
  const um = scale(main) / 1000;
  return {
    levels,
    others: images.filter((image) => !own.has(image.index)),
    stated: { x: um, y: um, source: 'Leica SCN metadata' },
  };
}

async function readVentana(images, xmp, report) {
  report.format = 'Ventana BIF';
  const tissue = [];
  for (const image of images) {
    const level = /\blevel\s*=\s*(\d+)/i.exec(await pageDescription(image))?.[1];
    if (level !== undefined) tissue.push(image);
  }
  const base = largest(tissue.length ? tissue : images);
  const { levels } = stackPyramid(tissue.length ? tissue : images, base);
  const scan = elements(xmp, 'iScan')[0]?.attrs ?? {};
  const mpp = Number(scan.ScanRes);
  if (Number(scan.Magnification)) report.magnification = Number(scan.Magnification);
  report.overlappingTiles = true;
  return {
    levels,
    others: images.filter((image) => !levels.includes(image)),
    stated: mpp > 0 ? { x: mpp, y: mpp, source: 'ScanRes in the Ventana metadata' } : undefined,
  };
}

async function readPhilips(images, xml, report) {
  report.format = 'Philips TIFF';
  const { levels, others } = stackPyramid(images, images[0], (image) => image.tiled);
  const spacing = /Name="DICOM_PIXEL_SPACING"[^>]*>([^<]*)</.exec(xml)?.[1].replace(/&quot;/g, '"');
  const [y, x] = [...(spacing ?? '').matchAll(/"([\d.]+)"/g)].map((m) => Number(m[1]) * 1000);
  return { levels, others, stated: x > 0 ? { x, y, source: 'DICOM pixel spacing in the Philips metadata' } : undefined };
}

async function readOme(images, xml, report) {
  report.format = 'OME-TIFF';
  const omeImages = elements(xml, 'Image').map(({ attrs, inner }) => {
    const pixels = elements(inner, 'Pixels')[0];
    return { name: attrs.Name, pixels: pixels?.attrs ?? {}, inner: pixels?.inner ?? '' };
  }).filter((image) => image.pixels.SizeX);
  if (!omeImages.length) {
    const companion = elements(xml, 'BinaryOnly')[0]?.attrs.MetadataFile;
    report.notes.push({
      id: 'ome-companion',
      text: companion
        ? `This file only holds pixels. Its description is in ${companion}, which has to sit next to it.`
        : 'The OME-XML describes no image.',
    });
    return stackPyramid(images, images[0]);
  }
  const main = omeImages[0];
  const size = (axis) => Number(main.pixels[`Size${axis}`]) || 1;
  report.ome = {
    images: omeImages.length,
    order: main.pixels.DimensionOrder ?? 'XYZCT',
    type: main.pixels.Type,
    sizeC: size('C'),
    sizeZ: size('Z'),
    sizeT: size('T'),
  };
  const files = new Set(elements(main.inner, 'UUID').map(({ attrs }) => attrs.FileName).filter(Boolean));
  if (files.size > 1) {
    report.ome.files = files.size;
    report.notes.push({ id: 'ome-multifile', text: `This image is split over ${files.size} files that have to stay together.` });
  }

  const base = images[0];
  report.channels = elements(main.inner, 'Channel').map(({ attrs }, i) => ({
    name: attrs.Name || `Channel ${i + 1}`,
    colour: omeColour(attrs.Color),
  }));
  report.channelCount = size('C');

  const subIfds = (await base.ifd.values(TAG.SubIFDs)) ?? [];
  let levels = [base];
  let others;
  if (subIfds.length) {
    report.pyramidStyle = 'subifd';
    for (const offset of subIfds.slice(0, 32)) {
      levels.push(await describeIfd(await report.source.readIfd(offset), undefined));
    }
    levels = levels.filter((level, i) => i === 0 || isReduction(base, level));
    others = [];
  } else {
    ({ levels, others } = stackPyramid(images, base));
    if (levels.length > 1) report.pyramidStyle = 'ifd';
  }
  // The other images in the XML are usually the label and the overview.
  const extra = omeImages.slice(1);
  if (extra.length) {
    others = extra.map(({ pixels, name }) => ({ width: Number(pixels.SizeX), height: Number(pixels.SizeY), name }));
  } else {
    others = others.filter((image) => image.width !== base.width || image.height !== base.height);
  }
  const x = toMicrometres(Number(main.pixels.PhysicalSizeX), main.pixels.PhysicalSizeXUnit ?? 'µm');
  const y = toMicrometres(Number(main.pixels.PhysicalSizeY), main.pixels.PhysicalSizeYUnit ?? 'µm');
  return { levels, others, stated: x ? { x, y: y ?? x, source: 'PhysicalSizeX in the OME-XML' } : undefined };
}

/** OME stores colours as one signed 32-bit RGBA number. */
function omeColour(text) {
  if (text === undefined || !Number.isFinite(Number(text))) return undefined;
  const value = Number(text) >>> 0;
  return `#${(value >>> 8).toString(16).padStart(6, '0')}`;
}

async function readGeneric(images, description, report) {
  const base = images[0];
  const subIfds = (await base.ifd.values(TAG.SubIFDs)) ?? [];
  let { levels, others } = stackPyramid(images, base);
  report.format = levels.length > 1 ? 'Pyramidal TIFF' : 'TIFF';
  if (levels.length > 1) report.pyramidStyle = 'ifd';
  if (levels.length === 1 && subIfds.length) {
    for (const offset of subIfds.slice(0, 32)) {
      const level = await describeIfd(await report.source.readIfd(offset), undefined);
      if (isReduction(base, level)) levels.push(level);
    }
    if (levels.length > 1) {
      report.format = 'Pyramidal TIFF';
      report.pyramidStyle = 'subifd';
    }
  }

  let stated;
  if (/^ImageJ=/.test(description)) {
    report.format = 'ImageJ TIFF';
    const unit = /^unit=(.+)$/m.exec(description)?.[1].trim().replace('\\u00B5', 'µ');
    const perUnit = await base.ifd.number(TAG.XResolution);
    const um = perUnit > 0 ? toMicrometres(1 / perUnit, unit) : undefined;
    if (um) stated = { x: um, y: um, source: 'ImageJ calibration' };
    const channels = Number(/^channels=(\d+)/m.exec(description)?.[1]);
    if (channels) report.channelCount = channels;
    others = others.filter((image) => image.width !== base.width);
  } else if (/<PerkinElmer-QPI-ImageDescription>/.test(description)) {
    report.format = 'Akoya QPTIFF';
    const planes = [base, ...others.filter((o) => o.width === base.width && o.height === base.height)];
    if (planes.length > 1) {
      report.channelCount = planes.length;
      report.channels = [];
      for (const plane of planes) {
        const name = elements(await pageDescription(plane), 'Name')[0]?.inner;
        report.channels.push({ name: name || `Channel ${report.channels.length + 1}` });
      }
    }
    others = others.filter((image) => !planes.includes(image) && !levels.some((l) => l.width === image.width));
  } else {
    const pages = others.filter((o) => o.width === base.width && o.height === base.height);
    if (pages.length) {
      report.pages = pages.length + 1;
      others = others.filter((o) => !pages.includes(o) && !levels.some((l) => l.width === o.width && l.height === o.height));
    }
  }
  return { levels, others, stated };
}

// ---- integrity ---------------------------------------------------------

/** Cut-off uploads keep a valid header, so look at where the last tiles should be. */
async function checkEnds(report) {
  const { size } = report.source.source;
  if (size === undefined) return;
  for (const level of report.levels) {
    const [offsets, counts] = level.tiled
      ? [TAG.TileOffsets, TAG.TileByteCounts]
      : [TAG.StripOffsets, TAG.StripByteCounts];
    const total = Math.min(level.ifd.count(offsets), level.ifd.count(counts));
    const from = Math.max(0, total - 4096);
    const starts = await level.ifd.values(offsets, from, total);
    const lengths = await level.ifd.values(counts, from, total);
    if (!starts || !lengths) continue;
    let end = 0;
    for (let i = 0; i < starts.length; i++) {
      if (lengths[i] > 0) end = Math.max(end, starts[i] + lengths[i]);
    }
    if (end > size) {
      report.truncated = { needs: end, has: size };
      return;
    }
  }
}

// ---- entry point -------------------------------------------------------

/** Returns undefined when the source isn't a TIFF at all. */
export async function readSlide(source) {
  const tiff = await Tiff.open(source);
  if (!tiff) return undefined;
  const { ifds, more, error } = await tiff.chain(MAX_IFDS);
  const images = [];
  for (const [index, ifd] of ifds.entries()) images.push(await describeIfd(ifd, index));
  if (!images.length) throw new TiffError('The file has a TIFF header but no images');

  const report = {
    kind: 'tiff',
    source: tiff,
    bigTiff: tiff.big,
    imageCount: images.length,
    moreImages: more,
    notes: [],
    channels: undefined,
    channelCount: undefined,
    pyramidStyle: 'ifd',
  };
  if (error) report.truncated = error.kind === 'truncated' ? { needs: undefined, has: source.size } : undefined;
  if (error?.kind === 'corrupt') report.corrupt = error.message;

  const description = (await images[0].ifd.text(TAG.ImageDescription)) ?? '';
  const software = (await images[0].ifd.text(TAG.Software)) ?? '';
  let xmp = '';
  if (images[0].ifd.has(TAG.XMP)) xmp = (await images[0].ifd.text(TAG.XMP)) ?? '';

  let found;
  if (images[0].ifd.has(TAG.NdpiFormat)) found = await readNdpi(images, report);
  else if (/^Aperio/.test(description)) found = await readAperio(images, description, report);
  else if (/<scn[\s>]/.test(description) && /leica-microsystems/.test(description)) found = await readLeica(images, description, report);
  else if (/<iScan[\s>]/.test(xmp)) found = await readVentana(images, xmp, report);
  else if (/<(?:\w+:)?OME[\s>]/.test(description)) found = await readOme(images, description, report);
  else if (/^Philips/.test(software) && /<DataObject/.test(description)) found = await readPhilips(images, description, report);
  else found = await readGeneric(images, description, report);

  report.levels = found.levels.map((level) => ({ ...level, downsample: found.levels[0].width / level.width }));
  report.others = found.others.map(({ width, height, name, index }) => ({ width, height, name, index }));

  const [base] = report.levels;
  report.width = base.width;
  report.height = base.height;
  report.pixelType = base.pixelType;
  report.rgb = base.samples >= 3 && (base.photometric === 2 || base.photometric === 6 || base.photometric === 5);
  report.channelCount ??= base.samples;
  report.channelCount = Math.max(report.channelCount, base.samples);

  settlePixelSize(report, found.stated, await resolutionTag(base.ifd));
  if (!report.truncated) await checkEnds(report);
  return report;
}
