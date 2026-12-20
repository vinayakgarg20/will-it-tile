// Prints what the readers find, as JSON: node scripts/report.js <file or URL>
import { openAsBlob } from 'node:fs';
import { BlobSource, UrlSource } from '../src/source.js';
import { probeServer } from '../src/server.js';
import { readSlide } from '../src/slide.js';
import { looksLikeZarr, readZarr } from '../src/zarr.js';

const [target] = process.argv.slice(2);
let report;
let source;
if (!/^https?:/.test(target)) {
  source = new BlobSource(await openAsBlob(target));
  report = await readSlide(source);
} else if (looksLikeZarr(target)) {
  report = await readZarr(target);
  source = report?.reader;
} else {
  const server = await probeServer(target);
  source = new UrlSource(target, server.size);
  report = await readSlide(source);
}
const size = (l) => ({ width: l.width, height: l.height });
console.log(JSON.stringify(report && {
  format: report.format,
  width: report.width,
  height: report.height,
  pixelType: report.pixelType,
  channelCount: report.channelCount,
  channels: report.channels?.map((c) => c.name),
  rgb: report.rgb,
  magnification: report.magnification,
  pixelSize: report.pixelSize,
  levels: report.levels.map((l) => ({
    ...size(l), tileWidth: l.tileWidth, tileHeight: l.tileHeight, tiled: l.tiled, compression: l.compression ?? l.compressionName,
  })),
  others: report.others.map(size),
  truncated: report.truncated,
  problem: report.problem,
  version: report.version,
  notes: report.notes.map((n) => n.id),
  requests: source.requests,
  bytesRead: source.bytesRead,
}, null, process.stdout.isTTY ? 1 : 0));
