// What the reader says about each fixture. The values come from
// scripts/make-fixtures.py, or from tifffile and OpenSlide for the real slide.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFile } from '../src/check.js';
import { readSlide } from '../src/slide.js';
import { asFile, fixture, SMALL_SVS } from './helpers.js';

const check = async (name) => checkFile(await asFile(fixture(name)));
const answers = (result) => Object.fromEntries(result.file.viewers.map((v) => [v.viewer, v.answer]));
const widths = (result) => result.report.levels.map((l) => l.width);
const noteIds = (result) => result.report.notes.map((n) => n.id);

test('a real Aperio slide', async () => {
  const result = await checkFile(await asFile(SMALL_SVS));
  const { report } = result;
  assert.equal(report.format, 'Aperio SVS');
  assert.deepEqual([report.width, report.height], [2220, 2967]);
  assert.deepEqual([report.levels[0].tileWidth, report.levels[0].tileHeight], [240, 240]);
  assert.equal(report.levels[0].compressionName, 'JPEG');
  assert.equal(report.magnification, 20);
  assert.equal(report.pixelSize.x, 0.499);
  assert.match(report.pixelSize.source, /Aperio/);
  // One level, plus a thumbnail, a label and an overview that must not count as levels.
  assert.deepEqual(widths(result), [2220]);
  assert.equal(report.others.length, 3);
  assert.equal(result.file.answer, 'yes');
  assert.deepEqual(answers(result), { osd: 'yes', viv: 'no' });
});

test('OME-TIFF with halved levels in SubIFDs', async () => {
  const result = await check('halves.ome.tif');
  assert.equal(result.report.format, 'OME-TIFF');
  assert.deepEqual(widths(result), [1024, 512, 256]);
  assert.deepEqual(result.report.channels.map((c) => c.name), ['DAPI', 'CD3', 'CD8']);
  assert.equal(result.report.pixelType, 'uint16');
  assert.deepEqual(result.report.pixelSize, { x: 0.325, y: 0.325, source: 'PhysicalSizeX in the OME-XML' });
  assert.deepEqual(answers(result), { osd: 'partly', viv: 'yes' });
});

test('levels that shrink by four are called out for Viv', async () => {
  const result = await check('quarters.ome.tif');
  assert.deepEqual(widths(result), [1024, 256, 64]);
  const viv = result.file.viewers.find((v) => v.viewer === 'viv');
  assert.equal(viv.answer, 'partly');
  assert.match(viv.why, /1, 4, 16/);
  assert.match(result.file.reason, /^Avivator assumes each level is half/);
});

test('Zstandard needs a newer geotiff.js than the viewers ship', async () => {
  const result = await check('zstd.ome.tif');
  assert.deepEqual(answers(result), { osd: 'no', viv: 'no' });
  assert.match(result.file.reason, /geotiff\.js 3/);
  assert.equal(result.file.fix.kind, 'ome');
});

test('JPEG 2000 needs a decoder, and the fix names both ways out', async () => {
  const result = await check('jpeg2000.ome.tif');
  assert.equal(answers(result).viv, 'decoder');
  assert.equal(result.file.answer, 'decoder');
  assert.deepEqual(result.file.fix, { kind: 'jpeg2000', then: 'ome' });
});

test('no pyramid', async () => {
  const result = await check('flat.ome.tif');
  assert.deepEqual(answers(result), { osd: 'partly', viv: 'partly' });
  assert.match(result.file.reason, /144 megapixels/);
});

test('plain pyramidal TIFF', async () => {
  const result = await check('pyramid.tif');
  assert.equal(result.report.format, 'Pyramidal TIFF');
  assert.ok(Math.abs(result.report.pixelSize.x - 0.5) < 1e-6);
  assert.equal(result.report.pixelSize.source, 'TIFF XResolution tag');
  assert.deepEqual(answers(result), { osd: 'yes', viv: 'no' });
});

test('a thumbnail with the same shape as the slide is not a level', async () => {
  const result = await check('thumbnail.tif');
  assert.deepEqual(widths(result), [1024, 512]);
  assert.deepEqual(result.report.others.map((o) => o.width), [200]);
});

test('big-endian files give the same answers', async () => {
  const [little, big] = await Promise.all([check('pyramid.tif'), check('big-endian.tif')]);
  assert.deepEqual(widths(big), widths(little));
  assert.deepEqual(big.report.pixelSize, little.report.pixelSize);
  assert.deepEqual(answers(big), answers(little));
});

test('300 dpi is not a pixel size', async () => {
  const result = await check('print-dpi.tif');
  assert.equal(result.report.pixelSize, undefined);
  assert.match(result.report.notes.find((n) => n.id === 'no-pixel-size').text, /300 dpi/);
});

test('two pixel sizes that disagree', async () => {
  const result = await check('conflict.ome.tif');
  assert.equal(result.report.pixelSize.x, 0.5);
  const note = result.report.notes.find((n) => n.id === 'pixel-size-conflict');
  assert.match(note.text, /0\.5 µm.*0\.25 µm/);
});

test('ImageJ calibration', async () => {
  const result = await check('imagej.tif');
  assert.equal(result.report.format, 'ImageJ TIFF');
  assert.ok(Math.abs(result.report.pixelSize.x - 0.65) < 1e-4);
  assert.equal(result.report.channelCount, 3);
  assert.ok(!noteIds(result).includes('no-pixel-size'));
});

test('a file that was cut short', async () => {
  const result = await check('cut-off.tif');
  assert.equal(result.file.headline, 'No, the file is incomplete');
  assert.equal(result.file.viewers.length, 0);
  assert.equal(result.file.fix, undefined);
});

test('cut off inside the directories, and at every other length, without crashing', async () => {
  const whole = await (await asFile(fixture('pyramid.tif'))).arrayBuffer();
  for (let length = 0; length < whole.byteLength; length += 997) {
    const result = await checkFile(new File([whole.slice(0, length)], 'part.tif'));
    assert.equal(result.file.answer, 'no', `cut at ${length}`);
  }
});

/** A source that is mostly a hole, so a 5 GB slide costs nothing. */
function sparse(size, parts) {
  return {
    size,
    async read(offset, length) {
      const out = new Uint8Array(Math.max(0, Math.min(length, size - offset)));
      for (const [at, bytes] of parts) {
        for (let i = Math.max(offset, at); i < Math.min(offset + out.length, at + bytes.length); i++) out[i - offset] = bytes[i - at];
      }
      return out;
    },
  };
}

test('NDPI over 4 GB keeps the high half of its offsets in a separate table', async () => {
  const ifdAt = 2 ** 32 + 4096;
  const stripAt = 2 ** 32 + 100;
  const entries = [
    [256, 4, 1, 100000], [257, 4, 1, 80000], [258, 3, 1, 8], [259, 3, 1, 7], [262, 3, 1, 6],
    [273, 4, 1, stripAt], [277, 3, 1, 3], [278, 4, 1, 80000], [279, 4, 1, 1000], [65420, 4, 1, 1], [65421, 11, 1, 40],
  ];
  const n = entries.length;
  const ifd = new DataView(new ArrayBuffer(2 + n * 12 + 8 + n * 4));
  ifd.setUint16(0, n, true);
  entries.forEach(([tag, type, count, value], i) => {
    const at = 2 + i * 12;
    ifd.setUint16(at, tag, true);
    ifd.setUint16(at + 2, type, true);
    ifd.setUint32(at + 4, count, true);
    if (type === 11) ifd.setFloat32(at + 8, value, true);
    else ifd.setUint32(at + 8, value % 2 ** 32, true);
    ifd.setUint32(2 + n * 12 + 8 + i * 4, type === 11 ? 0 : Math.floor(value / 2 ** 32), true);
  });
  const header = new DataView(new ArrayBuffer(12));
  header.setUint16(0, 0x4949, true);
  header.setUint16(2, 42, true);
  header.setBigUint64(4, BigInt(ifdAt), true);
  const report = await readSlide(sparse(5 * 2 ** 30, [[0, new Uint8Array(header.buffer)], [ifdAt, new Uint8Array(ifd.buffer)]]));
  assert.equal(report.format, 'Hamamatsu NDPI');
  assert.deepEqual([report.width, report.height], [100000, 80000]);
  assert.equal(report.magnification, 40);
  assert.equal(await report.levels[0].ifd.number(273), stripAt);
  assert.equal(report.truncated, undefined);
  assert.ok(report.notes.some((note) => note.id === 'ndpi64'));
});
