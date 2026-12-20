// The whole check, without the page: probe, read, judge.

import { BlobSource, UrlSource } from './source.js';
import { probeServer } from './server.js';
import { readSlide } from './slide.js';
import { sniff } from './sniff.js';
import { TiffError } from './tiff.js';
import { judgeFile, judgeServer } from './verdict.js';
import { looksLikeZarr, readZarr } from './zarr.js';

const nameOf = (url) => decodeURIComponent(new URL(url).pathname.replace(/\/+$/, '').split('/').pop());

async function readAndJudge(source, name) {
  let report;
  let other;
  try {
    report = await readSlide(source);
    if (!report) other = sniff(await source.read(0, 512), name);
  } catch (error) {
    if (!(error instanceof TiffError)) throw error;
    const truncated = error.kind === 'truncated';
    report = {
      kind: 'tiff', broken: true, notes: [], levels: [], others: [],
      ...(truncated ? { truncated: { has: source.size ?? 0 } } : { corrupt: error.message }),
    };
  }
  return { name, source, report, other, file: judgeFile(report, { name, other }) };
}

export async function checkFile(file) {
  return readAndJudge(new BlobSource(file), file.name);
}

export async function checkUrl(url, options = {}) {
  const name = nameOf(url);
  if (looksLikeZarr(url)) return checkZarr(url, name, options);

  const server = await probeServer(url, options);
  const result = { url, name, server, serverProblem: judgeServer(server) };
  if (server.access === 'status' || server.access === 'ok' || server.whole) {
    if (server.access === 'status') {
      // A folder address: an OME-Zarr doesn't have to be called .zarr.
      const zarr = await readZarr(url, options).catch(() => undefined);
      return zarr ? { ...(await finishZarr(zarr, url, name, options)) } : result;
    }
    const source = server.whole ? new BlobSource(server.whole) : new UrlSource(url, server.size, options);
    return { ...result, ...(await readAndJudge(source, name)) };
  }
  return result;
}

async function checkZarr(url, name, options) {
  let report;
  try {
    report = await readZarr(url, options);
  } catch {
    // fetch itself failed; the probe below finds out why
  }
  if (report) return finishZarr(report, url, name, options);
  const base = new URL(url);
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/zarr.json`;
  const server = await probeServer(base.href, options);
  if (server.access === 'status' && (server.status === 404 || server.status === 403)) {
    return {
      url, name, server,
      serverProblem: {
        headline: 'No Zarr metadata at this address',
        reason: `There is no zarr.json, .zgroup or .zattrs here (the server answers ${server.status}). Point at the folder that holds one of them.`,
      },
    };
  }
  return { url, name, server, serverProblem: judgeServer(server) };
}

async function finishZarr(report, url, name, options) {
  // Any file in the store shows how the server behaves; its metadata is the
  // one that certainly exists.
  const server = await probeServer(report.reader.url(report.zarrFormat === 3 ? 'zarr.json' : report.levels.length && report.imagePath === '' ? `${report.levels[0].path}/.zarray` : '.zgroup'), options);
  if (server.access === 'status') server.access = 'ok'; // optional files may be missing
  const sharded = report.levels.some((l) => l.shards);
  if (server.access === 'no-range' && !sharded) server.access = 'ok'; // whole chunks need no ranges
  server.missingStatus = report.reader.missingStatus;
  server.sharded = sharded;
  return {
    url, name, server, serverProblem: judgeServer(server), report, source: report.reader, file: judgeFile(report, { name }),
  };
}
