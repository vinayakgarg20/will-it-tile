// The commands shown on the page. CI runs the same strings on a real slide, so
// they can't drift from what works.

const quote = (text) => `'${text.replace(/'/g, "'\\''")}'`;
const stem = (name) => name.replace(/(\.ome)?\.(tiff?|svs|ndpi|scn|bif|qptiff|czi|nd2|lif|vsi|dcm|mrxs|ims|zarr)$/i, '') || 'slide';

export function convertCommands(kind, name, array = {}) {
  const input = name || 'slide';
  const out = /\.zarr$/i.test(input) ? `${stem(input)}-new` : stem(input); // never write over the input
  switch (kind) {
    case 'brightfield': return {
      title: 'Make a tiled, pyramidal TIFF',
      opensIn: 'OpenSeadragon with GeoTIFFTileSource',
      tool: 'libvips, built with OpenSlide',
      install: 'conda install -c conda-forge libvips openslide',
      lines: [`vips tiffsave ${quote(`${input}${needsRgb(input) ? '[rgb]' : ''}`)} ${quote(`${out}-web.tif`)} --tile --tile-width 256 --tile-height 256 --pyramid --compression jpeg --Q 90 --bigtiff`],
      note: 'This keeps the main image and its pixel size. The label and overview pictures are dropped.',
    };
    case 'ome': return {
      title: 'Make a pyramidal OME-TIFF',
      opensIn: 'Avivator and other Viv viewers',
      tool: 'bioformats2raw and raw2ometiff',
      install: 'conda install -c conda-forge -c ome bioformats2raw raw2ometiff blosc',
      lines: [
        FIND_BLOSC,
        `bioformats2raw ${quote(input)} ${quote(`${out}.zarr`)}`,
        `raw2ometiff ${quote(`${out}.zarr`)} ${quote(`${out}-web.ome.tif`)}`,
      ],
      note: 'The first line helps Java find a library that conda installed. The .zarr folder can be deleted afterwards.',
    };
    case 'zarr': return {
      title: 'Make an OME-Zarr',
      opensIn: 'Avivator and vizarr',
      tool: 'bioformats2raw',
      install: 'conda install -c conda-forge -c ome bioformats2raw blosc',
      lines: [FIND_BLOSC, `bioformats2raw ${quote(input)} ${quote(`${out}.zarr`)}`],
      note: 'The first line helps Java find a library that conda installed. In vizarr, add /0 to the end of the address to open the first image.',
    };
    case 'ngff': return {
      title: 'Write it again as OME-Zarr, with a pyramid',
      opensIn: 'Avivator and vizarr',
      tool: 'Python and ngff-zarr',
      install: 'pip install ngff-zarr',
      interpreter: 'python',
      lines: [ngffScript(input, `${out}.ome.zarr`, array)],
      note: array.pixelSize
        ? 'The axes and pixel size come from the metadata that is there now.'
        : 'Nothing in the array says what its axes are or how big a pixel is. Check dims, and replace the 1.0 values with the real size.',
    };
    default: return undefined;
  }
}

function ngffScript(input, output, { path, dims, shape = [], pixelSize }) {
  const names = dims ?? ['t', 'c', 'z', 'y', 'x'].slice(-Math.max(2, shape.length));
  const space = names.filter((name) => ['z', 'y', 'x'].includes(name));
  const size = { z: 1, y: pixelSize?.y ?? 1, x: pixelSize?.x ?? 1 };
  const python = (number) => (Number.isInteger(number) ? `${number}.0` : String(number));
  // Halve until the smallest level fits on a screen.
  const longest = Math.max(1, ...names.map((name, i) => (['y', 'x'].includes(name) ? shape[i] ?? 1 : 1)));
  const factors = [];
  for (let factor = 2; longest / (factor / 2) > 1024; factor *= 2) factors.push(`{"y": ${factor}, "x": ${factor}}`);
  return `import zarr
import ngff_zarr as nz

image = nz.to_ngff_image(
    zarr.open_array(${JSON.stringify(path ? `${input}/${path}` : input)}, mode="r"),
    dims=[${names.map((name) => JSON.stringify(String(name))).join(', ')}],
    scale={${space.map((name) => `"${name}": ${python(size[name])}`).join(', ')}},
    axes_units={${space.map((name) => `"${name}": "micrometer"`).join(', ')}},
)
pyramid = nz.to_multiscales(image, [${factors.join(', ')}])
nz.to_ngff_zarr(${JSON.stringify(output)}, pyramid)`;
}

// Both tools load blosc through Java, which doesn't look inside a conda environment.
const FIND_BLOSC = 'export JAVA_OPTS="-Djna.library.path=$CONDA_PREFIX/lib"';

/** openslideload returns RGBA, which JPEG can't hold. Plain TIFFs load as RGB already. */
const needsRgb = (name) => /\.(svs|ndpi|scn|bif|mrxs|vms|vmu)$/i.test(name);

export const JPEG2000_SNIPPET = `npm install geotiff-jpeg2000

import { addDecoder } from 'geotiff';
import { registerJpeg2000 } from 'geotiff-jpeg2000';

registerJpeg2000(addDecoder); // once, before opening any file`;

export const SERVER_FIXES = {
  s3: JSON.stringify([{
    AllowedOrigins: ['*'],
    AllowedMethods: ['GET', 'HEAD'],
    AllowedHeaders: ['*'],
    ExposeHeaders: ['Content-Range', 'Content-Length', 'ETag'],
  }], null, 2),
  nginx: `location /slides/ {
  if ($request_method = OPTIONS) {
    add_header Access-Control-Allow-Origin "*";
    add_header Access-Control-Allow-Methods "GET, HEAD";
    add_header Access-Control-Allow-Headers "Range";
    return 204;
  }
  add_header Access-Control-Allow-Origin "*" always;
  add_header Access-Control-Expose-Headers "Content-Range, Content-Length" always;
}`,
  local: 'npx http-server . --cors',
};

/** Lets someone see the same thing from a terminal, or send it to whoever runs the server. */
export const curlCheck = (url) =>
  `curl -s -o /dev/null -D - -H 'Origin: https://example.org' -H 'Range: bytes=0-99' ${quote(url)}`;
