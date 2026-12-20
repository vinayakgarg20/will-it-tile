// Each way a server can get in the way, told apart from inside a browser.
import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { checkUrl } from '../src/check.js';
import { probeServer } from '../src/server.js';
import { bytesOf, fakeServer, fixture, PAGE, SMALL_SVS } from './helpers.js';

const URL_ = 'https://slides.example/a/slide.svs';
let slide;
before(async () => { slide = await bytesOf(SMALL_SVS); });

const probe = (options, url = URL_, extra = {}) =>
  probeServer(url, { fetch: fakeServer({ '/a/slide.svs': slide }, options), page: PAGE, ...extra });

test('a server that does everything right', async () => {
  const result = await probe();
  assert.equal(result.access, 'ok');
  assert.equal(result.size, slide.length);
  assert.equal(result.head.ok, true);
  assert.equal(result.sizeHidden, false);
});

test('no CORS headers', async () => assert.equal((await probe({ cors: false })).access, 'cors'));
test('CORS, but not for the Range header', async () => assert.equal((await probe({ allowRange: false })).access, 'range-header'));
test('server down', async () => assert.equal((await probe({ down: true })).access, 'unreachable'));
test('not found', async () => {
  const result = await probe({}, 'https://slides.example/nothing.svs');
  assert.deepEqual([result.access, result.status], ['status', 404]);
});
test('a server that never answers', async () => assert.equal((await probe({ silent: true }, URL_, { patience: 20 })).access, 'timeout'));
test('HEAD refused, as signed links often do', async () => {
  const result = await probe({ head: false });
  assert.equal(result.access, 'ok');
  assert.deepEqual(result.head, { ok: false, status: 403 });
});
test('size hidden from the page, then found with HEAD', async () => {
  const result = await probe({ exposeRange: false });
  assert.equal(result.sizeHidden, true);
  assert.equal(result.size, slide.length);
});
test('http address on an https page', async () => {
  const fetch = fakeServer({});
  const result = await probeServer('http://slides.example/a.svs', { fetch, page: PAGE });
  assert.equal(result.access, 'mixed');
  assert.equal(fetch.log.length, 0);
});
test('a local address from a public page is not the same as a server that is down', async () => {
  for (const host of ['localhost:8080', '127.0.0.1', '[::1]:9000']) {
    assert.equal((await probe({ down: true }, `http://${host}/a.svs`)).access, 'private', host);
  }
  const local = { page: new URL('http://localhost:5173/') };
  assert.equal((await probe({ down: true }, 'http://localhost:8080/a.svs', local)).access, 'unreachable');
});

test('ranges ignored: the slide is still read, and the server still gets the blame', async () => {
  const result = await checkUrl(URL_, { fetch: fakeServer({ '/a/slide.svs': slide }, { ranges: false }), page: PAGE });
  assert.match(result.serverProblem.headline, /won't send parts/);
  assert.equal(result.report.width, 2220);
  assert.equal(result.file.answer, 'yes');
});

test('reading a slide by range leaves most of it alone', async () => {
  const fetch = fakeServer({ '/a/slide.svs': slide });
  const result = await checkUrl(URL_, { fetch, page: PAGE });
  assert.equal(result.serverProblem, undefined);
  assert.equal(result.report.pixelSize.x, 0.499);
  assert.ok(result.source.bytesRead < slide.length / 5, `${result.source.bytesRead} of ${slide.length}`);
  assert.ok(fetch.log.every((r) => r.method === 'HEAD' || r.range), 'every GET asks for a range');
});

test('a slide cut short on the server', async () => {
  const part = await bytesOf(fixture('cut-off.tif'));
  const result = await checkUrl('https://slides.example/cut.tif', { fetch: fakeServer({ '/cut.tif': part }), page: PAGE });
  assert.equal(result.file.headline, 'No, the file is incomplete');
});

test('names in the address are decoded', async () => {
  const result = await checkUrl('https://slides.example/my%20slide.svs', { fetch: fakeServer({ '/my%20slide.svs': slide }), page: PAGE });
  assert.equal(result.name, 'my slide.svs');
});
