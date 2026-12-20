import { openAsBlob } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export const SMALL_SVS = here('../public/examples/CMU-1-Small-Region.svs');
export const fixture = (name) => here(`./fixtures/${name}`);

/** A File, the way the page gets one from a drop. */
export async function asFile(path) {
  const blob = await openAsBlob(path);
  return new File([blob], path.split('/').pop());
}

/**
 * A fetch that behaves like a browser talking to one server.
 * `files` maps a path to bytes; everything else is a 404.
 */
export function fakeServer(files, {
  cors = true, allowRange = true, ranges = true, head = true, exposeRange = true, missing = 404, down = false, silent = false,
} = {}) {
  const log = [];
  const serve = async (url, { method = 'GET', headers = {}, mode, signal } = {}) => {
    const path = new URL(url).pathname;
    log.push({ method, path, range: headers.Range, mode });
    if (silent) {
      return new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
    }
    if (down) throw new TypeError('Failed to fetch');
    if (mode === 'no-cors') return { type: 'opaque', status: 0, ok: false, headers: new Headers() };
    if (!cors || (headers.Range && !allowRange)) throw new TypeError('Failed to fetch');
    const bytes = files[path];
    if (!bytes) return new Response('', { status: missing });
    if (method === 'HEAD') {
      return head
        ? new Response(null, { status: 200, headers: { 'content-length': String(bytes.length) } })
        : new Response(null, { status: 403 });
    }
    const range = /bytes=(\d+)-(\d+)/.exec(headers.Range ?? '');
    if (range && ranges) {
      const [from, to] = [Number(range[1]), Math.min(Number(range[2]), bytes.length - 1)];
      if (from >= bytes.length) return new Response('', { status: 416 });
      return new Response(bytes.subarray(from, to + 1), {
        status: 206,
        headers: exposeRange ? { 'content-range': `bytes ${from}-${to}/${bytes.length}` } : {},
      });
    }
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
  };
  return Object.assign(serve, { log });
}

export const bytesOf = (path) => readFile(path).then((b) => new Uint8Array(b));
export const json = (value) => new TextEncoder().encode(JSON.stringify(value));
export const PAGE = new URL('https://page.example/');
