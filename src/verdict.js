// Decides what will open a slide, and why. Each rule here comes from the
// viewer's own source code; docs/rules.md says where.

import { round } from './slide.js';

// What each library can decode, by TIFF compression number.
const GEOTIFF_2 = new Set([1, 5, 7, 8, 32773, 32946, 34887, 50001]);
const GEOTIFF_3 = new Set([...GEOTIFF_2, 50000]);
const PLUGIN_JPEG2000 = new Set([33005, 34712]);

// Codecs zarrita registers by itself.
const ZARRITA = new Set([
  'blosc', 'lz4', 'zstd', 'gzip', 'zlib', 'transpose', 'bytes', 'crc32c', 'shuffle', 'numcodecs.shuffle',
  'delta', 'numcodecs.delta', 'bitround', 'numcodecs.bitround', 'vlen-utf8', 'json2', 'fixedscaleoffset',
  'scale_offset', 'cast_value', 'sharding_indexed',
]);

const BIG = 8192; // without a pyramid, anything wider is slow: all of it loads to show any of it
const TOO_BIG = 1e9; // pixels; as RGBA that is 4 GB, more than a browser tab can hold

export const VIEWERS = {
  osd: { name: 'OpenSeadragon', with: 'GeoTIFFTileSource', url: 'https://github.com/pearcetm/GeoTIFFTileSource' },
  viv: { name: 'Avivator', with: 'Viv', url: 'https://avivator.gehlenborglab.org/' },
  vizarr: { name: 'vizarr', with: 'zarrita', url: 'https://hms-dbmi.github.io/vizarr/' },
};

const yes = (viewer, why) => ({ viewer, answer: 'yes', why });
const decoder = (viewer, why) => ({ viewer, answer: 'decoder', why });
const partly = (viewer, why) => ({ viewer, answer: 'partly', why });
const no = (viewer, why) => ({ viewer, answer: 'no', why });

function tiffCodec(level) {
  const { compression, compressionName, bits } = level;
  if (PLUGIN_JPEG2000.has(compression)) {
    return bits > 16
      ? { can: 'no', why: `JPEG 2000 with ${bits}-bit samples has no browser decoder.` }
      : { can: 'plugin', why: `The tiles are ${compressionName}, which geotiff.js can't decode by itself.` };
  }
  if (compression === 7 && bits > 8) return { can: 'no', why: `The tiles are ${bits}-bit JPEG. Browser decoders only read 8-bit JPEG.` };
  if (GEOTIFF_2.has(compression)) return { can: 'yes' };
  if (GEOTIFF_3.has(compression)) {
    return { can: 'geotiff3', why: `The tiles are ${compressionName}, which needs geotiff.js 3. These viewers still ship version 2.` };
  }
  return { can: 'no', why: `The tiles are ${compressionName}, and geotiff.js has no decoder for it.` };
}

const megapixels = ({ width, height }) => `${Math.round((width * height) / 1e6).toLocaleString('en')} megapixels`;

/** An image whose full size has to load before anything shows. */
function wholeImage(viewer, base, why) {
  return base.width * base.height > TOO_BIG
    ? no(viewer, `${why} All ${megapixels(base)} would have to load, which is more than a browser tab can hold.`)
    : partly(viewer, `${why} All ${megapixels(base)} load before you see the overview.`);
}

function judgeOsd(report, codec) {
  const v = 'osd';
  const [base] = report.levels;
  if (!base.tiled && base.width * base.height > BIG * BIG / 4) {
    return no(v, report.format === 'Hamamatsu NDPI'
      ? 'Each level is one huge JPEG. Hamamatsu adds an index for reading parts of it, but geotiff.js doesn\'t use that index.'
      : 'The image is stored in rows, not tiles, so showing a corner means reading full-width strips.');
  }
  if (codec.can === 'no' || codec.can === 'geotiff3') return no(v, codec.why);
  if (!['uint8', 'uint16'].includes(base.pixelType)) {
    return no(v, `It draws unsigned 8 and 16-bit images. This one is ${base.pixelType}, which comes out black or wrong.`);
  }
  if (report.pyramidStyle === 'subifd' && report.levels.length > 1 && base.width > BIG) {
    return wholeImage(v, base, 'The smaller levels are in SubIFDs, which it ignores.');
  }
  if (report.levels.length === 1 && base.width > BIG) return wholeImage(v, base, 'There is no pyramid.');
  if (report.channelCount > base.samples) {
    return partly(v, `It draws one image at a time and can't blend the ${report.channelCount} channels.`);
  }
  if (report.overlappingTiles) {
    return partly(v, 'This scanner\'s tiles overlap and only slide-aware readers line them up, so expect visible seams.');
  }
  const drift = report.levels.some((l) => Math.abs((l.width / l.height) / (base.width / base.height) - 1) > 0.015);
  if (drift) return partly(v, 'The levels have slightly different proportions, so some are left out and it may load slowly.');
  if (codec.can === 'plugin') return decoder(v, `${codec.why} Add geotiff-jpeg2000.`);
  return yes(v, report.levels.length > 1 ? 'Tiled, with a pyramid, and in a compression it can decode.' : 'Small enough to open without a pyramid.');
}

function judgeViv(report, codec, name) {
  const v = 'viv';
  const [base] = report.levels;
  const named = /ome\.tiff?|\.companion\.ome/.test(name);
  if (report.format !== 'OME-TIFF') {
    if (/\.tiff?/i.test(name) && base.width <= BIG && codec.can === 'yes' && base.samples === 1) {
      return yes(v, 'It opens small plain TIFFs, one channel per page.');
    }
    if (/\.tiff?/i.test(name) && base.samples > 1) {
      return no(v, 'It reads RGB only from OME-TIFF. A plain TIFF has to have one channel per page.');
    }
    return no(v, /\.tiff?/i.test(name)
      ? 'It reads pyramids from OME-TIFF only. A plain TIFF is loaded at full size.'
      : 'It picks its reader from the file name, and only knows OME-TIFF, TIFF and Zarr.');
  }
  if (!named) {
    return no(v, `It picks its reader from the file name. Rename the file so it ends in .ome.tif (now: ${name || 'no name'}).`);
  }
  if (report.ome?.files > 1) return partly(v, 'The image is split over several files. Open the .companion.ome file instead.');
  if (codec.can === 'no' || codec.can === 'geotiff3') return no(v, codec.why);
  if (/64|complex|bit$|^bit/.test(report.ome?.type ?? '') && report.ome.type !== 'double') return no(v, `Pixel type ${report.ome.type} isn't supported.`);
  if (report.levels.length === 1 && base.width > BIG) return wholeImage(v, base, 'There is no pyramid.');
  const halves = report.levels.every((l, i) => Math.abs(l.width - Math.floor(base.width / 2 ** i)) <= 1);
  if (!halves) {
    return partly(v, `It assumes each level is half the one above. Here the steps are ${report.levels.map((l) => round(l.downsample)).join(', ')}, so zoomed-out views come out misplaced.`);
  }
  if (codec.can === 'plugin') return decoder(v, `${codec.why} Viv takes extra decoders, but the hosted Avivator has none.`);
  return yes(v, 'An OME-TIFF in a layout and compression it reads.');
}

function judgeZarr(report) {
  const unknown = (report.levels[0]?.codecs ?? []).filter((c) => !ZARRITA.has(c));
  const [base] = report.levels;
  const flat = report.levels.length === 1 && Math.max(base?.width ?? 0, base?.height ?? 0) > BIG;
  const problems = {
    array: 'This is a bare array. Viewers need the OME-Zarr group above it, with multiscales metadata.',
    'no-multiscales': 'The group has no multiscales metadata, so viewers can\'t tell which array is the image. If you know which one it is, check its address here.',
    'missing-levels': `The metadata lists arrays that aren't there: ${report.missing?.join(', ')}.`,
    'no-xy': 'The axes don\'t include both x and y.',
  };
  if (report.problem === 'plate') {
    return [
      no('viv', 'It opens single images. Point it at one field, such as a well\'s 0 folder.'),
      yes('vizarr', 'It lays out the wells of a plate.'),
    ];
  }
  if (report.problem) return [no('viv', problems[report.problem]), no('vizarr', problems[report.problem])];
  if (flat) return ['viv', 'vizarr'].map((v) => wholeImage(v, base, 'There is no pyramid.'));
  if (unknown.length) {
    const why = `The chunks use ${unknown.join(', ')}, which zarrita doesn't include.`;
    const jpeg2k = unknown.every((c) => c === 'jpeg2k');
    return [decoder('viv', why), jpeg2k ? yes('vizarr', 'It registers its own jpeg2k codec.') : decoder('vizarr', why)];
  }
  const ok = `OME-Zarr ${report.version ?? ''} in codecs it can decode.`.replace('  ', ' ');
  if (report.wrapper) {
    const why = `The address is the wrapper bioformats2raw writes around its images. Add /${report.imagePath} to it.`;
    return [yes('viv', 'It reads the first image inside a bioformats2raw folder.'), partly('vizarr', why)];
  }
  return [yes('viv', ok), yes('vizarr', ok)];
}

const HEADLINES = {
  yes: 'Yes, this opens in a browser viewer',
  decoder: 'Yes, with one extra decoder',
  partly: 'Only partly. Converting it is safer',
  no: 'No, convert it first',
};

/**
 * @param {object|undefined} report from readSlide or readZarr
 * @param {{ name: string, other?: {id: string, name: string} }} file
 */
export function judgeFile(report, { name, other }) {
  if (!report) return judgeOther(other);
  if (report.corrupt || report.truncated) {
    const { needs, has } = report.truncated ?? {};
    return {
      answer: 'no',
      headline: report.truncated ? 'No, the file is incomplete' : 'No, the file is damaged',
      reason: report.truncated
        ? `${needs ? `Its tiles should run to byte ${needs.toLocaleString('en')}` : 'Its directories point past the end'}, but the file stops at ${has.toLocaleString('en')}. The copy or upload was probably cut short. Copy it again and compare sizes.`
        : report.corrupt,
      viewers: [],
      fix: undefined,
    };
  }
  if (report.kind === 'zarr') {
    const viewers = judgeZarr(report);
    return finish(viewers, report, viewers.find((v) => v.answer !== 'yes') ?? viewers[0]);
  }
  const codec = tiffCodec(report.levels[0]);
  const viewers = [judgeOsd(report, codec), judgeViv(report, codec, name)];
  return finish(viewers, report, viewers[report.format === 'OME-TIFF' ? 1 : 0]);
}

const RANK = ['yes', 'decoder', 'partly', 'no'];

function finish(viewers, report, main) {
  // On a tie, the viewer made for this kind of file is the one to talk about.
  const best = viewers.reduce((a, b) => (RANK.indexOf(b.answer) < RANK.indexOf(a.answer) ? b : a), main);
  return {
    answer: best.answer,
    headline: HEADLINES[best.answer],
    reason: best.why.replace(/^It /, `${VIEWERS[best.viewer].name} `), // the headline has no viewer beside it
    bestViewer: best.viewer,
    viewers,
    fix: best.answer === 'yes' ? undefined : fixFor(report, best),
  };
}

function judgeOther(other) {
  const notASlide = {
    html: 'The address leads to a web page, not to the file. Use the direct download link: on GitHub that is the "raw" address; Google Drive and Dropbox share links usually don\'t work at all.',
    'storage-error': 'The storage service sent back an error message instead of the file. The link may have expired.',
    lfs: 'This is a Git LFS pointer, a short text file standing in for the real one. Run git lfs pull, or use the download link.',
    empty: 'There are no bytes in it. The copy or upload probably failed.',
    zip: 'Unpack it first, then check the slide inside.',
    gzip: 'Unpack it first, then check the slide inside.',
    picture: 'Any browser shows it as an ordinary picture. It isn\'t a slide: there are no tiles, levels or slide metadata.',
  }[other.id];
  if (notASlide) {
    return { answer: other.id === 'picture' ? 'yes' : 'no', headline: other.id === 'picture' ? `Yes, it's a plain ${other.name}` : `This isn't a slide. It's ${other.name[0].toLowerCase()}${other.name.slice(1)}`, reason: notASlide, viewers: [] };
  }
  if (other.id === 'unknown') {
    return { answer: 'no', headline: 'Not a format this page knows', reason: 'It is neither a TIFF nor one of the other slide formats recognised here. Bio-Formats may still read it.', viewers: [], fix: { kind: 'zarr' } };
  }
  return {
    answer: 'no',
    headline: 'No, convert it first',
    reason: other.id === 'mrxs'
      ? 'MIRAX slides are a small .mrxs file plus a folder of data files. Keep the two together when converting.'
      : `${other.name} isn't based on TIFF or Zarr, so the common web viewers can't read it.`,
    viewers: [],
    fix: { kind: other.id === 'mrxs' ? 'brightfield' : 'zarr' },
  };
}

// ---- what to do about it -----------------------------------------------

function fixFor(report, best) {
  if (report.kind === 'zarr') {
    if (best.answer === 'decoder') return undefined;
    if (report.problem && report.problem !== 'array') return undefined; // which array is the image isn't known
    const [base] = report.levels;
    const path = [report.imagePath, base.path].filter(Boolean).join('/');
    return { kind: 'ngff', array: { path, dims: report.axes?.map((axis) => axis.name), shape: base.shape, pixelSize: report.pixelSize } };
  }
  if (best.answer === 'decoder') return { kind: 'jpeg2000', then: isBrightfield(report) ? 'brightfield' : 'ome' };
  return { kind: isBrightfield(report) ? 'brightfield' : 'ome' };
}

const isBrightfield = (report) => report.rgb && report.levels[0].bits === 8;

/** What the server does to the answer. Undefined when it isn't in the way. */
export function judgeServer(server) {
  if (!server) return undefined;
  const status = server.status;
  switch (server.access) {
    case 'ok': return undefined;
    case 'no-range': return {
      headline: 'The server won\'t send parts of the file',
      reason: 'Viewers fetch a few tiles at a time with range requests. This server ignores them and sends the whole file every time.',
      fix: 'range',
    };
    case 'range-header': return {
      headline: 'The server blocks range requests from other sites',
      reason: 'It lets web pages download the whole file, but not ask for part of it: its CORS settings don\'t allow the Range header.',
      fix: 'cors',
    };
    case 'cors': return {
      headline: 'The server doesn\'t let web pages read this file',
      reason: 'The server answers, but without CORS headers the browser withholds the answer. Any web viewer on another site will fail the same way, whatever the file is.',
      fix: 'cors',
    };
    case 'mixed': return {
      headline: 'The address starts with http://',
      reason: 'Pages served over https aren\'t allowed to read http addresses. Try the same address with https://.',
    };
    case 'status': return {
      headline: {
        401: 'The server wants a login', 403: 'The server refuses access', 404: 'There is nothing at this address', 410: 'There is nothing at this address',
      }[status] ?? `The server answered with an error (${status})`,
      reason: {
        401: 'Viewers can\'t log in for you. Use a public address or a signed link.',
        403: 'The file is private, the signed link has expired, or the link was signed for a different kind of request.',
        404: 'Check the spelling, including upper and lower case.',
      }[status] ?? 'Try again later, or check the address.',
    };
    case 'private': return {
      headline: 'This page can\'t reach your own computer or network',
      reason: 'Browsers ask before they let a public website read a local address, and some refuse outright. If nothing asked, check that the server is running. You can also drop the file here, which needs no server.',
    };
    case 'timeout': return {
      headline: 'The server is too slow to answer',
      reason: 'Nothing came back within 20 seconds. Try again later. A viewer would be stuck in the same place.',
    };
    default: return {
      headline: 'No answer from this address',
      reason: 'The server name may be wrong, the server may be off, or it may only be reachable from inside a network this computer isn\'t on.',
    };
  }
}
