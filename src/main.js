import wasmUrl from '@cornerstonejs/codec-openjpeg/decodewasm?url';
import { checkFile, checkUrl } from './check.js';
import { convertCommands, curlCheck, JPEG2000_SNIPPET, SERVER_FIXES } from './commands.js';
import { round } from './slide.js';
import { VIEWERS } from './verdict.js';

const $ = (id) => document.getElementById(id);

const HF = 'https://huggingface.co/datasets/erikgabr/wsi-testdata/resolve/main';
const EXAMPLES = [
  ['Aperio SVS', new URL('examples/CMU-1-Small-Region.svs', new URL(import.meta.env.BASE_URL, location.href)).href],
  ['JPEG 2000 SVS', `${HF}/svs/CMU-1-JP2K-33005/CMU-1-JP2K-33005.svs`],
  ['NDPI', `${HF}/ndpi/CMU-1/CMU-1.ndpi`],
  ['OME-Zarr', 'https://livingobjects.ebi.ac.uk/idr/zarr/v0.4/idr0062A/6001240.zarr'],
  ['A server without CORS', 'https://downloads.openmicroscopy.org/images/SVS/77917.svs'],
];

/** h('p', { class: 'x' }, 'text', child, ...) — text always goes in as text. */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter((c) => c !== undefined && c !== false && c !== null));
  return node;
}

// ---- running a check ---------------------------------------------------

let run = 0;

async function start(input) {
  const mine = ++run;
  const isFile = input instanceof File;
  $('result').hidden = true;
  $('status').className = 'busy';
  $('status').textContent = `Reading ${isFile ? input.name : 'the address'}…`;
  try {
    const result = await (isFile ? checkFile(input) : checkUrl(input));
    if (mine !== run) return;
    $('status').className = '';
    $('status').textContent = '';
    show(result, () => mine === run);
  } catch (error) {
    if (mine !== run) return;
    console.error(error);
    $('status').className = 'failed';
    $('status').textContent = `The check stopped: ${error.message}`;
  }
}

function startUrl(text) {
  let url = text.trim();
  if (!url) return;
  if (/^(s3|gs):\/\//.test(url)) {
    $('status').className = 'failed';
    $('status').textContent = 'Browsers can\'t read s3:// or gs:// addresses. Use the https:// address of the same object.';
    $('result').hidden = true;
    run++;
    return;
  }
  if (!/^[a-z][a-z\d+.-]*:/i.test(url)) url = `https://${url}`;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (!parsed || !/^https?:$/.test(parsed.protocol)) {
    $('status').className = 'failed';
    $('status').textContent = 'That isn\'t a web address. It should start with https://.';
    $('result').hidden = true;
    run++;
    return;
  }
  $('url').value = parsed.href;
  // In the fragment, so a signed link never reaches this site's server.
  history.replaceState(null, '', `#url=${encodeURIComponent(parsed.href)}`);
  start(parsed.href);
}

function startFile(file) {
  $('url').value = '';
  history.replaceState(null, '', location.pathname + location.search);
  start(file);
}

// ---- the result --------------------------------------------------------

const ANSWERS = { yes: 'Opens', decoder: 'Needs a decoder', partly: 'Partly', no: 'Won\'t open' };

function show(result, current) {
  const { file, serverProblem, report } = result;
  const tone = serverProblem ? 'no' : file.answer;
  const article = $('result');
  article.replaceChildren(
    h('section', { class: `verdict ${tone}` },
      h('p', { class: 'name' }, result.name),
      h('h2', {}, serverProblem?.headline ?? file.headline),
      h('p', { class: 'why' }, serverProblem?.reason ?? file.reason),
      serverProblem && file && h('p', { class: 'why' }, `The file itself: ${lowerFirst(file.headline)}. ${file.reason}`),
    ),
    ...serverFix(serverProblem, result.url),
    ...fileFix(file?.fix, result),
    ...(file?.viewers.length ? [viewerSection(file.viewers)] : []),
    ...(report && !report.broken && report.levels.length ? [insideSection(result, current)] : []),
    ...(result.server ? [serverSection(result.server)] : []),
  );
  article.hidden = false;
}

const lowerFirst = (text) => text[0].toLowerCase() + text.slice(1);

function viewerSection(viewers) {
  return h('section', {},
    h('h3', {}, 'Viewer by viewer'),
    h('dl', { class: 'viewers' }, viewers.map(({ viewer, answer, why }) => {
      const about = VIEWERS[viewer];
      return h('div', {},
        h('dt', {}, h('a', { href: about.url }, about.name), h('small', {}, ` with ${about.with}`)),
        h('dd', {}, h('b', { class: `tag ${answer}` }, ANSWERS[answer]), ' ', why));
    })));
}

function codeBlock(text, label) {
  const button = h('button', {
    type: 'button',
    class: 'copy',
    'aria-label': `Copy ${label}`,
    onclick: async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Select and copy';
      }
      setTimeout(() => { button.textContent = 'Copy'; }, 1600);
    },
  }, 'Copy');
  return h('div', { class: 'code' }, h('pre', { tabindex: '0' }, h('code', {}, text)), button);
}

function fileFix(fix, { name }) {
  if (!fix) return [];
  if (fix.kind === 'jpeg2000') {
    return [
      h('section', {},
        h('h3', {}, 'If you run the viewer: add the decoder'),
        codeBlock(JPEG2000_SNIPPET, 'the decoder code'),
        h('p', { class: 'note' }, 'For OpenSeadragon the decoder has to go into the worker pool. ',
          h('a', { href: 'https://github.com/vinayakgarg20/geotiff-jpeg2000#with-geotiffjss-own-pool-openseadragon' }, 'How to do that'))),
      conversion(convertCommands(fix.then, name), 'If you only have the file: convert it'),
    ];
  }
  const commands = convertCommands(fix.kind, name, fix.array);
  return commands ? [conversion(commands, commands.title)] : [];
}

function conversion(commands, title) {
  return h('section', {},
    h('h3', {}, title),
    codeBlock(commands.lines.join('\n'), 'the conversion command'),
    h('p', { class: 'note' }, `The result opens in ${commands.opensIn}. ${commands.note}`),
    h('p', { class: 'note' }, `Uses ${commands.tool}: `, h('code', {}, commands.install)));
}

function serverFix(problem, url) {
  if (!problem?.fix) return [];
  const parts = [h('h3', {}, 'Fix the server')];
  if (problem.fix === 'cors') {
    parts.push(
      h('p', {}, 'Whoever runs the server has to allow it. No file conversion will help.'),
      h('details', { open: true }, h('summary', {}, 'Amazon S3: bucket, Permissions, CORS'), codeBlock(SERVER_FIXES.s3, 'the S3 settings')),
      h('details', {}, h('summary', {}, 'nginx'), codeBlock(SERVER_FIXES.nginx, 'the nginx settings')),
      h('details', {}, h('summary', {}, 'A folder on your own computer'), codeBlock(SERVER_FIXES.local, 'the command')),
    );
  } else {
    parts.push(h('p', {}, 'Use storage that answers range requests with status 206. Amazon S3, Google Cloud Storage, Azure Blob Storage, nginx and Apache all do for plain files. Python\'s http.server doesn\'t. Compressing responses on the fly can also switch ranges off.'));
  }
  parts.push(h('p', { class: 'note' }, 'To see the headers yourself, or show them to the person who runs it:'), codeBlock(curlCheck(url), 'the curl command'));
  return [h('section', {}, parts)];
}

const fact = (term, ...value) => h('div', {}, h('dt', {}, term), h('dd', {}, value));

function insideSection({ report, source }, current) {
  const figure = h('figure', { class: 'preview' }, h('p', {}, 'Drawing a preview…'));
  const { pixelSize, channels, levels, others } = report;
  const [base] = levels;
  const um = pixelSize && round(pixelSize.x);
  const square = pixelSize && Math.abs(pixelSize.x / pixelSize.y - 1) < 0.005;
  const size = source.size;

  const section = h('section', {},
    h('h3', {}, 'What\'s inside'),
    h('div', { class: 'inside' },
      figure,
      h('dl', { class: 'facts' },
        fact('Format', [report.format, report.version && ` ${report.version}`, report.zarrFormat && ` (Zarr v${report.zarrFormat})`, report.bigTiff && ' (BigTIFF)'].filter(Boolean).join('')),
        size !== undefined && fact('File size', formatBytes(size)),
        report.width && fact('Full size', `${report.width.toLocaleString('en')} × ${report.height.toLocaleString('en')} px`),
        fact('Pixel size', pixelSize ? `${um}${square ? '' : ` × ${round(pixelSize.y)}`} µm` : 'Not recorded',
          pixelSize && h('small', {}, `From: ${pixelSize.source}`)),
        report.magnification && fact('Scanned at', `${report.magnification}×`),
        fact('Pixel type', base.pixelType ?? base.dtype),
        fact('Compression', base.compressionName ?? (base.codecs.join(' + ') || 'None')),
        fact('Channels', report.rgb ? 'Colour (RGB)' : String(report.channelCount ?? 1),
          channels?.length > 0 && !report.rgb && h('ul', { class: 'channels' }, channels.slice(0, 12).map((c) =>
            h('li', {}, c.colour && swatch(c.colour), c.name)), channels.length > 12 && h('li', {}, `and ${channels.length - 12} more`))),
        report.ome?.sizeZ > 1 && fact('Focus planes', String(report.ome.sizeZ)),
        report.ome?.sizeT > 1 && fact('Time points', String(report.ome.sizeT)),
        others.length > 0 && fact('Other pictures', `${others.length}, such as the label, overview or thumbnail`),
      )),
    report.width ? levelTable(levels) : undefined,
    report.notes.length > 0 && h('ul', { class: 'notes' }, report.notes.map((n) => h('li', {}, n.text))),
  );
  const traffic = h('p', { class: 'note' });
  section.append(traffic);
  drawPreview(report, figure, traffic, source, current);
  return section;
}

function swatch(colour) {
  const node = h('i', { class: 'swatch' });
  node.style.background = colour;
  return node;
}

/** Small levels are rounded to whole pixels, so 2.007 really means 2. */
const scaleOf = (n) => (Math.abs(n / Math.round(n) - 1) < 0.02 ? Math.round(n) : round(n));

function levelTable(levels) {
  const isZarr = levels[0].chunks !== undefined;
  return h('div', { class: 'scroll' }, h('table', {},
    h('caption', {}, levels.length === 1 ? 'One level, no pyramid' : `${levels.length} pyramid levels`),
    h('thead', {}, h('tr', {}, ['Level', 'Pixels', 'Scale', isZarr ? 'Chunk' : 'Tile'].map((t) => h('th', { scope: 'col' }, t)))),
    h('tbody', {}, levels.map((level, i) => {
      const bar = h('i', { class: 'bar' });
      bar.style.width = `${Math.max(1.5, 100 / level.downsample)}%`;
      return h('tr', {},
        h('td', {}, String(i)),
        h('td', { class: 'pixels' }, `${level.width.toLocaleString('en')} × ${level.height.toLocaleString('en')}`, bar),
        h('td', {}, i === 0 ? 'full' : `1/${scaleOf(level.downsample)}`),
        h('td', {}, level.tiled ? `${level.tileWidth} × ${level.tileHeight}` : 'not tiled'));
    }))));
}

async function drawPreview(report, figure, traffic, source, current) {
  const started = performance.now();
  try {
    const { previewTiff, previewZarr, setUpDecoders } = await import('./preview.js');
    setUpDecoders({ wasmUrl });
    const preview = await (report.kind === 'zarr' ? previewZarr(report) : previewTiff(report));
    if (!current()) return;
    const canvas = h('canvas', { width: preview.width, height: preview.height, role: 'img', 'aria-label': 'Preview of the slide' });
    const context = canvas.getContext('2d');
    if (preview.bitmap) context.drawImage(preview.bitmap, 0, 0);
    else context.putImageData(new ImageData(preview.rgba, preview.width, preview.height), 0, 0);
    figure.replaceChildren(canvas, h('figcaption', {},
      `Level ${report.levels.indexOf(preview.level)}, decoded here`,
      preview.channels > 1 && report.channelCount > preview.channels && `, first ${preview.channels} channels`));
  } catch (error) {
    if (!current()) return;
    if (error.name !== 'NoPreview') console.warn(error);
    figure.replaceChildren(h('p', {}, `No preview. ${error.message}`));
  }
  if (source.requests) {
    traffic.textContent = `Read ${formatBytes(source.bytesRead)} in ${source.requests} ${source.requests === 1 ? 'request' : 'requests'}${source.size ? `, out of ${formatBytes(source.size)}` : ''}. Preview in ${((performance.now() - started) / 1000).toFixed(1)} s.`;
  }
}

function formatBytes(n) {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 1 : 0)} ${units[i]}`;
}

function serverSection(server) {
  const rows = [];
  const add = (ok, title, text) => rows.push(h('li', { class: ok }, h('b', {}, title), ' ', text));
  const { access, head, crossOrigin } = server;
  const readable = ['ok', 'no-range'].includes(access);
  if (access === 'cors') add('bad', 'CORS', 'No header that lets other sites read this file.');
  else if (access === 'range-header') add('bad', 'CORS', 'Allows a plain download, but not the Range header.');
  else if (readable) add('good', 'CORS', crossOrigin ? 'Other sites may read this file.' : 'Not needed: the file is on the same site as this page.');
  if (access === 'ok' && !server.sharded && server.status !== 206) add('good', 'Ranges', 'Not needed: each chunk is fetched whole.');
  else if (access === 'ok') add('good', 'Ranges', 'Sends just the bytes asked for (206).');
  else if (access === 'no-range') add('bad', 'Ranges', 'Ignored. The whole file comes back every time (200).');
  if (head && !head.ok) {
    add(server.sharded ? 'bad' : 'info', 'HEAD', `Refused${head.status ? ` (${head.status})` : ''}. ${server.sharded
      ? 'This store is sharded, and zarrita sends HEAD before reading a shard, so chunks will fail to load.'
      : 'Slides still open. Signed links often allow GET only, and some tools ask with HEAD first.'}`);
  } else if (head) add('good', 'HEAD', 'Answered.');
  if (server.sizeHidden) add('info', 'File size', 'Hidden: Content-Range isn\'t in Access-Control-Expose-Headers. Most viewers cope, but this page can\'t check for a cut-off file.');
  if (server.missingStatus === 403) add('bad', 'Missing files', 'Answered with 403 instead of 404. Zarr leaves out empty chunks, and zarrita treats 403 as an error, so blank areas will fail. On S3, allow ListBucket.');
  if (!rows.length) return '';
  return h('section', {}, h('h3', {}, 'The server'), h('ul', { class: 'checks' }, rows));
}

// ---- input -------------------------------------------------------------

$('examples').append(...EXAMPLES.flatMap(([label, url], i) => [
  i > 0 ? ', ' : '',
  h('a', { href: `#url=${encodeURIComponent(url)}`, onclick: (event) => { event.preventDefault(); startUrl(url); } }, label),
]));
$('form').addEventListener('submit', (event) => {
  event.preventDefault();
  startUrl($('url').value);
});
$('file').addEventListener('change', (event) => {
  const [file] = event.target.files;
  if (file) startFile(file);
  event.target.value = ''; // so choosing the same file again works
});

let depth = 0;
const hasFiles = (event) => event.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  depth++;
  document.body.classList.add('dragging');
});
addEventListener('dragleave', (event) => {
  if (hasFiles(event) && --depth <= 0) {
    depth = 0;
    document.body.classList.remove('dragging');
  }
});
addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  depth = 0;
  document.body.classList.remove('dragging');
  const [item] = event.dataTransfer.items;
  if (item?.webkitGetAsEntry?.()?.isDirectory) {
    run++;
    $('result').hidden = true;
    $('status').className = 'failed';
    $('status').textContent = 'Folders can\'t be dropped here. Put an OME-Zarr on a web server (npx http-server . --cors) and paste its address.';
    return;
  }
  const [file] = event.dataTransfer.files;
  if (file) startFile(file);
});

function fromHash() {
  const url = new URLSearchParams(location.hash.slice(1)).get('url');
  if (url) startUrl(url);
}
addEventListener('hashchange', fromHash);
fromHash();
