// Random access over a File or a URL, with a block cache so that walking
// directories in a remote slide doesn't turn into one request per tag.

const BLOCK = 64 * 1024;

class BlockSource {
  constructor(size) {
    this.size = size; // undefined when a server hides Content-Range
    this.requests = 0;
    this.bytesRead = 0;
    this.blocks = new Map();
  }

  async read(offset, length) {
    if (!(offset >= 0) || !(length >= 0)) {
      throw new RangeError(`Invalid read of ${length} bytes at ${offset}`);
    }
    if (this.size !== undefined) {
      if (offset >= this.size) return new Uint8Array(0);
      length = Math.min(length, this.size - offset);
    }
    if (length === 0) return new Uint8Array(0);
    if (length > 8 * BLOCK) return this.fetchCounted(offset, length);

    const first = Math.floor(offset / BLOCK);
    const last = Math.floor((offset + length - 1) / BLOCK);
    const blocks = [];
    for (let i = first; i <= last; i++) {
      if (!this.blocks.has(i)) {
        const start = i * BLOCK;
        const end = this.size === undefined ? start + BLOCK : Math.min(start + BLOCK, this.size);
        const pending = this.fetchCounted(start, end - start);
        pending.catch(() => this.blocks.delete(i)); // let a later read retry
        this.blocks.set(i, pending);
      }
      blocks.push(this.blocks.get(i));
    }
    const data = await Promise.all(blocks);
    const out = new Uint8Array(length);
    let filled = 0;
    for (let n = 0; n < data.length; n++) {
      const from = n === 0 ? offset - first * BLOCK : 0;
      const part = data[n].subarray(from, from + length - filled);
      out.set(part, filled);
      filled += part.length;
      if (data[n].length < BLOCK) break; // end of file
    }
    return out.subarray(0, filled);
  }

  async fetchCounted(offset, length) {
    const data = await this.fetchBytes(offset, length);
    this.requests += 1;
    this.bytesRead += data.length;
    return data;
  }
}

export class BlobSource extends BlockSource {
  constructor(blob) {
    super(blob.size);
    this.blob = blob;
  }

  async fetchBytes(offset, length) {
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer());
  }
}

export class UrlSource extends BlockSource {
  constructor(url, size, { fetch: fetchImpl = (...args) => fetch(...args) } = {}) {
    super(size);
    this.url = url;
    this.fetchImpl = fetchImpl;
  }

  async fetchBytes(offset, length) {
    const response = await this.fetchImpl(this.url, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    });
    if (response.status === 416) return new Uint8Array(0);
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`The server answered ${response.status} to a range request`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
