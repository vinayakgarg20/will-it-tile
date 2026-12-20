import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { checkFile } from '../src/check.js';
import { convertCommands, curlCheck } from '../src/commands.js';

const other = async (bytes, name) => (await checkFile(new File([bytes], name)));

test('things that are not slides are named, not called corrupt', async () => {
  const dicom = new Uint8Array(512);
  dicom.set(new TextEncoder().encode('DICM'), 128);
  for (const [bytes, name, id] of [
    ['', 'a.svs', 'empty'],
    ['<!DOCTYPE html><html>', 'a.svs', 'html'],
    ['<?xml version="1.0"?><Error><Code>AccessDenied</Code></Error>', 'a.svs', 'storage-error'],
    ['version https://git-lfs.github.com/spec/v1\noid', 'a.svs', 'lfs'],
    ['ZISRAWFILE\0\0\0\0\0\0', 'a.czi', 'czi'],
    [dicom, 'a.dcm', 'dicom'],
    [new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'a.mrxs', 'mrxs'],
    [new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'a.jpg', 'picture'],
    ['PK\x03\x04', 'a.zip', 'zip'],
    ['something else entirely', 'a.xyz', 'unknown'],
  ]) {
    const result = await other(bytes, name);
    assert.equal(result.other?.id, id, name);
    assert.ok(result.file.headline && result.file.reason);
  }
});

const shellWords = (line) =>
  execFileSync('sh', ['-c', `printf '%s\\n' ${line}`], { encoding: 'utf8' }).trimEnd().split('\n');

test('awkward file names survive the shell', () => {
  const name = "it's $HOME; a `test`.svs";
  const [line] = convertCommands('brightfield', name).lines;
  const words = shellWords(line);
  assert.equal(words[2], `${name}[rgb]`);
  assert.equal(words[3], "it's $HOME; a `test`-web.tif");
  for (const kind of ['ome', 'zarr']) {
    assert.ok(shellWords(convertCommands(kind, name).lines[1]).includes(name), kind);
  }
  assert.ok(shellWords(curlCheck("https://x.example/a'b?c=1&d=2")).includes("https://x.example/a'b?c=1&d=2"));
});

test('the Python script states the axes, pixel size and levels', () => {
  const [known] = convertCommands('ngff', 'a.zarr', { path: '0', dims: ['c', 'y', 'x'], shape: [3, 3000, 5000], pixelSize: { x: 0.25, y: 0.5 } }).lines;
  assert.match(known, /open_array\("a\.zarr\/0", mode="r"\)/);
  assert.match(known, /dims=\["c", "y", "x"\]/);
  assert.match(known, /scale=\{"y": 0\.5, "x": 0\.25\}/);
  assert.equal(known.match(/"x": \d+\}/g).length, 3); // 2500, 1250, 625
  const [bare] = convertCommands('ngff', 'a.zarr', { shape: [4, 100, 100] }).lines;
  assert.match(bare, /dims=\["z", "y", "x"\]/);
  assert.match(bare, /"x": 1\.0/);
});

test('an axis name from a remote file cannot add code to the script', () => {
  const [script] = convertCommands('ngff', 'a.zarr', { dims: ['x"]); import os; (["', 'y', 'x'], shape: [1, 10, 10] }).lines;
  assert.ok(script.includes('dims=["x\\"]); import os; ([\\"", "y", "x"]'));
});

test('output never overwrites input', () => {
  for (const name of ['a.tif', 'a.ome.tif', 'a.zarr', 'a', '']) {
    for (const kind of ['brightfield', 'ome']) {
      for (const line of convertCommands(kind, name).lines) {
        const files = shellWords(line).filter((w) => /^(a|slide)/.test(w));
        assert.equal(new Set(files).size, files.length, line);
      }
    }
  }
});
