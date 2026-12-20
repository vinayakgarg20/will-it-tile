import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { relative } from 'node:path';
import { test } from 'node:test';
import { checkUrl } from '../src/check.js';
import { bytesOf, fakeServer, fixture, json, PAGE } from './helpers.js';

const ROOT = 'https://data.example/image.zarr';
const axes = [{ name: 'c', type: 'channel' }, { name: 'y', type: 'space', unit: 'micrometer' }, { name: 'x', type: 'space', unit: 'micrometer' }];
const datasets = [0, 1].map((i) => ({
  path: String(i), coordinateTransformations: [{ type: 'scale', scale: [1, 0.5 * 2 ** i, 0.25 * 2 ** i] }],
}));

function v2({ codec = 'blosc', sizes = [4096, 2048], root = {}, name = '/image.zarr' } = {}) {
  const files = {
    [`${name}/.zgroup`]: json({ zarr_format: 2 }),
    [`${name}/.zattrs`]: json({ multiscales: [{ version: '0.4', axes, datasets: datasets.slice(0, sizes.length) }], ...root }),
  };
  sizes.forEach((n, i) => {
    files[`${name}/${i}/.zarray`] = json({ zarr_format: 2, shape: [3, n, n], chunks: [1, 256, 512], dtype: '<u2', compressor: { id: codec }, filters: null });
  });
  return files;
}

function v3({ shard = false } = {}) {
  const files = { '/image.zarr/zarr.json': json({ zarr_format: 3, node_type: 'group', attributes: { ome: { version: '0.5', multiscales: [{ axes, datasets }] } } }) };
  [4096, 2048].forEach((n, i) => {
    const inner = [{ name: 'bytes', configuration: { endian: 'little' } }, { name: 'zstd' }];
    files[`/image.zarr/${i}/zarr.json`] = json({
      zarr_format: 3, node_type: 'array', shape: [3, n, n], data_type: 'uint16',
      chunk_grid: { name: 'regular', configuration: { chunk_shape: shard ? [3, 2048, 2048] : [1, 512, 512] } },
      codecs: shard ? [{ name: 'sharding_indexed', configuration: { chunk_shape: [1, 512, 512], codecs: inner } }] : inner,
    });
  });
  return files;
}

const check = (files, options, url = ROOT) => checkUrl(url, { fetch: fakeServer(files, options), page: PAGE });
const answers = (result) => result.file.viewers.map((v) => v.answer);

test('version 0.4', async () => {
  const result = await check(v2());
  const { report } = result;
  assert.deepEqual([report.version, report.zarrFormat, report.width, report.channelCount, report.pixelType], ['0.4', 2, 4096, 3, 'uint16']);
  assert.deepEqual([report.pixelSize.x, report.pixelSize.y], [0.25, 0.5]);
  assert.deepEqual([report.levels[0].tileWidth, report.levels[0].tileHeight], [512, 256]);
  assert.deepEqual(answers(result), ['yes', 'yes']);
});

test('version 0.5', async () => {
  const { report, file } = await check(v3());
  assert.deepEqual([report.version, report.zarrFormat, report.levels.length], ['0.5', 3, 2]);
  assert.equal(file.answer, 'yes');
});

test('shards: chunk size is the inner one, and HEAD and ranges matter', async () => {
  const good = await check(v3({ shard: true }));
  assert.equal(good.report.levels[0].tileWidth, 512);
  assert.equal(good.server.sharded, true);
  assert.equal(good.serverProblem, undefined);
  const refused = await check(v3({ shard: true }), { head: false });
  assert.equal(refused.server.head.ok, false);
  const noRanges = await check(v3({ shard: true }), { ranges: false });
  assert.match(noRanges.serverProblem.headline, /won't send parts/);
});

test('without shards a server may ignore ranges', async () => {
  assert.equal((await check(v2(), { ranges: false })).serverProblem, undefined);
});

test('storage that answers 403 for missing files', async () => {
  const result = await check(v2(), { missing: 403 });
  assert.equal(result.server.missingStatus, 403);
  assert.equal(result.report.width, 4096);
});

test('no CORS headers', async () => {
  const result = await check(v2(), { cors: false });
  assert.equal(result.server.access, 'cors');
});

test('nothing there', async () => {
  assert.equal((await check({})).serverProblem.headline, 'No Zarr metadata at this address');
});

test('a codec zarrita does not have', async () => {
  assert.deepEqual(answers(await check(v2({ codec: 'jpeg2k' }))), ['decoder', 'yes']);
  assert.deepEqual(answers(await check(v2({ codec: 'imagecodecs_jpegxl' }))), ['decoder', 'decoder']);
});

test('one big level', async () => {
  const small = await check(v2({ sizes: [12000] }));
  assert.deepEqual(answers(small), ['partly', 'partly']);
  const huge = await check(v2({ sizes: [60000] }));
  assert.deepEqual(answers(huge), ['no', 'no']);
});

test('a plate, a bare array, a plain group and a missing level', async () => {
  const group = json({ zarr_format: 2 });
  const plate = await check({ '/image.zarr/.zgroup': group, '/image.zarr/.zattrs': json({ plate: { wells: [{ path: 'A/1' }] } }) });
  assert.deepEqual(answers(plate), ['no', 'yes']);
  const array = await check({ '/image.zarr/.zarray': json({ shape: [100, 100], chunks: [10, 10], dtype: '|u1', compressor: null }) });
  assert.equal(array.report.problem, 'array');
  assert.equal(array.file.fix.kind, 'ngff');
  assert.equal((await check({ '/image.zarr/.zgroup': group })).report.problem, 'no-multiscales');
  const files = v2();
  delete files['/image.zarr/1/.zarray'];
  const missing = await check(files);
  assert.equal(missing.report.problem, 'missing-levels');
  assert.match(missing.file.reason, /aren't there: 1/);
});

test('a folder not called .zarr', async () => {
  const result = await check(v2({ name: '/plain' }), {}, 'https://data.example/plain');
  assert.equal(result.report.width, 4096);
});

test('the wrapper bioformats2raw writes', async () => {
  const root = fixture('wrapper.zarr');
  const files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = `${entry.parentPath ?? entry.path}/${entry.name}`;
    files[`/wrapper.zarr/${relative(root, path)}`] = await bytesOf(path);
  }
  const result = await check(files, {}, 'https://data.example/wrapper.zarr/');
  assert.equal(result.report.wrapper, true);
  assert.equal(result.report.width, 1024);
  assert.deepEqual(answers(result), ['yes', 'partly']);
  assert.match(result.file.viewers[1].why, /Add \/0 /);
});
