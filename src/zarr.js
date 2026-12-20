// Reads OME-Zarr metadata over HTTP: versions 0.1 to 0.5, plus the wrapper
// group that bioformats2raw puts around its images.

import { round, toMicrometres } from './slide.js';

const ZARR_UNITS = {
  angstrom: 1e-4, nanometer: 1e-3, micrometer: 1, millimeter: 1e3, centimeter: 1e4, meter: 1e6, picometer: 1e-6, inch: 25400,
};

export const looksLikeZarr = (url) => /\.zarr(\/|$)/i.test(new URL(url).pathname);

export class ZarrReader {
  constructor(url, { fetch: fetchImpl = (...args) => fetch(...args) } = {}) {
    const root = new URL(url);
    root.pathname = root.pathname.replace(/(\/(zarr\.json|\.zattrs|\.zgroup|\.zarray|\.zmetadata))?\/*$/, '');
    root.hash = '';
    this.root = root;
    this.fetchImpl = fetchImpl;
    this.requests = 0;
    this.bytesRead = 0;
    this.missingStatus = undefined;
  }

  url(path) {
    const url = new URL(this.root);
    url.pathname += `/${path}`;
    return url.href;
  }

  async json(path) {
    const response = await this.fetchImpl(this.url(path));
    this.requests += 1;
    if (response.status === 404 || response.status === 403) {
      response.body?.cancel().catch(() => {});
      this.missingStatus = response.status;
      return undefined;
    }
    if (!response.ok) throw new Error(`The server answered ${response.status} for ${path}`);
    const text = await response.text();
    this.bytesRead += text.length;
    try {
      return JSON.parse(text);
    } catch {
      return undefined; // a web page answering every address with 200
    }
  }

  /** @returns {{ format: 2|3, type: 'group'|'array', attrs, meta } | undefined} */
  async node(path) {
    const at = (file) => (path ? `${path}/${file}` : file);
    if (this.format !== 2) {
      const v3 = await this.json(at('zarr.json'));
      if (v3?.node_type) {
        this.format = 3;
        return { format: 3, type: v3.node_type, attrs: v3.attributes ?? {}, meta: v3 };
      }
      if (this.format === 3) return undefined; // a store doesn't mix formats
    }
    const [attrs, group, array] = await Promise.all([
      this.json(at('.zattrs')), this.json(at('.zgroup')), this.json(at('.zarray')),
    ]);
    if (array || group) this.format = 2;
    if (array) return { format: 2, type: 'array', attrs: attrs ?? {}, meta: array };
    if (group || attrs) return { format: 2, type: 'group', attrs: attrs ?? {}, meta: group ?? {} };
    return undefined;
  }
}

function describeArray(node, path) {
  const { meta } = node;
  if (node.format === 2) {
    return {
      path,
      shape: meta.shape,
      chunks: meta.chunks,
      dtype: describeV2Type(meta.dtype),
      codecs: [meta.compressor?.id, ...(meta.filters ?? []).map((f) => f.id)].filter(Boolean),
    };
  }
  const sharding = meta.codecs?.find((c) => c.name === 'sharding_indexed');
  const codecs = [...(sharding?.configuration.codecs ?? meta.codecs ?? [])].map((c) => c.name);
  const outer = meta.chunk_grid?.configuration?.chunk_shape;
  return {
    path,
    shape: meta.shape,
    chunks: sharding ? sharding.configuration.chunk_shape : outer,
    shards: sharding ? outer : undefined,
    dtype: meta.data_type,
    codecs,
  };
}

function describeV2Type(dtype) {
  const match = /^[<>|]([a-z])(\d+)$/.exec(dtype);
  const kind = { u: 'uint', i: 'int', f: 'float', b: 'bool', c: 'complex' }[match?.[1]];
  return kind ? (kind === 'bool' ? 'bool' : `${kind}${Number(match[2]) * 8}`) : String(dtype);
}

function readAxes(multiscale, rank) {
  const axes = multiscale.axes ?? ['t', 'c', 'z', 'y', 'x'].slice(-rank);
  return axes.map((axis) => (typeof axis === 'string' ? { name: axis } : axis));
}

/** Returns undefined when there is no Zarr node at the address. */
export async function readZarr(url, options) {
  const reader = new ZarrReader(url, options);
  const root = await reader.node('');
  if (!root) return undefined;
  const report = {
    kind: 'zarr',
    reader,
    url: reader.root.href,
    zarrFormat: root.format,
    notes: [],
    levels: [],
    others: [],
    imagePath: '',
  };

  let node = root;
  let ome = root.attrs.ome ?? root.attrs;
  if (root.type === 'array') return { ...report, format: 'Zarr array', problem: 'array', levels: [describeArray(root, '')] };
  if (ome.plate) {
    const well = ome.plate.wells?.[0]?.path;
    return { ...report, format: 'OME-Zarr plate', version: ome.version ?? ome.plate.version, problem: 'plate', well, wells: ome.plate.wells?.length };
  }
  if (!ome.multiscales && ome['bioformats2raw.layout'] !== undefined) {
    const series = (await reader.node('OME'))?.attrs;
    const listed = (series?.ome ?? series)?.series;
    report.imagePath = listed?.[0] ?? '0';
    report.wrapper = true;
    report.images = listed?.length;
    node = await reader.node(report.imagePath);
    ome = node?.attrs.ome ?? node?.attrs ?? {};
  }
  if (!ome.multiscales?.length) return { ...report, format: 'Zarr group', problem: 'no-multiscales' };

  const [multiscale] = ome.multiscales;
  report.format = 'OME-Zarr';
  report.version = ome.version ?? multiscale.version;
  const paths = multiscale.datasets.map((d) => d.path);
  const join = (path) => (report.imagePath ? `${report.imagePath}/${path}` : path);
  const arrays = await Promise.all(paths.map((path) => reader.node(join(path))));
  const missing = paths.filter((_, i) => arrays[i]?.type !== 'array');
  if (missing.length) return { ...report, problem: 'missing-levels', missing };
  report.levels = arrays.map((array, i) => describeArray(array, paths[i]));

  const [base] = report.levels;
  const axes = readAxes(multiscale, base.shape.length);
  report.axes = axes;
  const at = (name) => axes.findIndex((axis) => axis.name === name);
  const x = at('x');
  const y = at('y');
  if (x < 0 || y < 0) return { ...report, problem: 'no-xy' };
  for (const level of report.levels) {
    Object.assign(level, {
      width: level.shape[x],
      height: level.shape[y],
      tileWidth: level.chunks[x],
      tileHeight: level.chunks[y],
      compressionName: level.codecs.filter((c) => c !== 'bytes').join(' + ') || 'None',
      downsample: base.shape[x] / level.shape[x],
      tiled: true,
    });
  }
  report.width = base.width;
  report.height = base.height;
  report.pixelType = base.dtype;
  const c = axes.findIndex((axis) => axis.type === 'channel' || axis.name === 'c');
  report.channelCount = c < 0 ? 1 : base.shape[c];
  report.channels = ome.omero?.channels?.map((channel, i) => ({
    name: channel.label || `Channel ${i + 1}`,
    colour: /^#?[\da-f]{6}$/i.test(channel.color ?? '') ? `#${channel.color.replace('#', '')}` : undefined,
    window: channel.window,
  }));
  report.planesPerChunk = base.chunks.reduce((n, size, i) => (i === x || i === y ? n : n * Math.min(size, base.shape[i])), 1);

  const own = multiscale.datasets[0].coordinateTransformations?.find((t) => t.type === 'scale')?.scale;
  const outer = multiscale.coordinateTransformations?.find((t) => t.type === 'scale')?.scale;
  const factor = ZARR_UNITS[axes[x].unit] ?? toMicrometres(1, axes[x].unit);
  if (own && factor) {
    report.pixelSize = {
      x: own[x] * (outer?.[x] ?? 1) * factor,
      y: own[y] * (outer?.[y] ?? 1) * (ZARR_UNITS[axes[y].unit] ?? factor),
      source: 'scale in the OME-Zarr metadata',
    };
  } else {
    report.notes.push({
      id: 'no-pixel-size',
      text: own
        ? `The scale is ${round(own[x])} but no unit is given, so it can't be read as a pixel size.`
        : 'No pixel size in the metadata, so measurements and scale bars need the real value typed in.',
    });
  }
  return report;
}
