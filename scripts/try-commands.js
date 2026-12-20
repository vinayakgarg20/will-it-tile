// Runs the conversion commands the page shows, on real files, then checks that
// the page is happy with the result: node scripts/try-commands.js [kind ...]
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { openAsBlob } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkFile, checkUrl } from '../src/check.js';
import { convertCommands } from '../src/commands.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const SVS = ['public/examples/CMU-1-Small-Region.svs', "it's a slide.svs"];
const CASES = {
  brightfield: [...SVS, "it's a slide-web.tif", 'osd'],
  ome: [...SVS, "it's a slide-web.ome.tif", 'viv'],
  zarr: [...SVS, "it's a slide.zarr", 'viv'],
  ngff: ['test/fixtures/wrapper.zarr/0/0', 'array.zarr', 'array-new.ome.zarr', 'vizarr'],
};

/** Serves a folder through the fetch interface, so a local store can be checked like a remote one. */
const folder = (root) => async (url, { method, headers } = {}) => {
  const bytes = await readFile(join(root, decodeURIComponent(new URL(url).pathname))).catch(() => undefined);
  if (!bytes) return new Response('', { status: 404 });
  if (method === 'HEAD') return new Response(null, { headers: { 'content-length': String(bytes.length) } });
  const range = /bytes=(\d+)-(\d+)/.exec(headers?.Range ?? '');
  if (!range) return new Response(bytes);
  const from = Number(range[1]);
  const to = Math.min(Number(range[2]), bytes.length - 1);
  return new Response(bytes.subarray(from, to + 1), { status: 206, headers: { 'content-range': `bytes ${from}-${to}/${bytes.length}` } });
};

const kinds = process.argv.slice(2);
for (const kind of kinds.length ? kinds : Object.keys(CASES)) {
  const [source, name, output, viewer] = CASES[kind];
  const work = await mkdtemp(join(tmpdir(), 'will-it-tile-'));
  try {
    await cp(join(repo, source), join(work, name), { recursive: true });
    const { lines, interpreter = 'sh' } = convertCommands(kind, name, kind === 'ngff' ? { shape: [1, 3, 1, 4096, 4096] } /* asks for three levels */ : undefined);
    const block = lines.join('\n');
    console.log(block);
    execFileSync(interpreter, [...(interpreter === 'sh' ? ['-e'] : []), '-c', block], { cwd: work, stdio: ['ignore', 'ignore', 'inherit'] });
    const result = /\.zarr$/.test(output)
      ? await checkUrl(`http://localhost/${encodeURIComponent(output)}`, { fetch: folder(work) })
      : await checkFile(new File([await openAsBlob(join(work, output))], output));
    const answer = result.file?.viewers.find((v) => v.viewer === viewer)?.answer;
    const { width, height, levels, pixelSize } = result.report ?? {};
    console.log(`  ${viewer}: ${answer}, ${width} × ${height}, ${levels?.length} levels, ${pixelSize?.x} µm\n`);
    if (answer !== 'yes') process.exitCode = 1;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
