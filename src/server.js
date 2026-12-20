// What a web server lets a browser do with a file. A page can't see why a
// cross-origin request failed, so this works it out from several requests.

const FIRST_BYTES = 64 * 1024;
const WHOLE_FILE_LIMIT = 64 * 1024 * 1024;
const PATIENCE = 20_000; // ms to wait for the first headers

const isLocal = (host) =>
  host === 'localhost' || host === '[::1]' || host.endsWith('.localhost') || /^127\./.test(host);

const isPrivate = (host) =>
  isLocal(host) || host.endsWith('.local') || /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host);

/** Like fetch, but gives up if no headers arrive. The body may take its time. */
async function fetchHeaders(fetchImpl, url, init, patience) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new DOMException('No answer', 'TimeoutError')), patience);
  try {
    return await fetchImpl(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** The body is never wanted from a request that only tests access. */
const drop = (response) => response.body?.cancel().catch(() => {});

function parseTotal(contentRange) {
  const total = /\/(\d+)\s*$/.exec(contentRange ?? '')?.[1];
  return total === undefined ? undefined : Number(total);
}

/**
 * @returns {Promise<object>} `access` is one of
 *   ok           ranges work
 *   no-range     readable, but the server sends the whole file every time
 *   range-header CORS allows a plain GET but not the Range header
 *   cors         the server answers, but CORS keeps the answer from the page
 *   mixed        an http: address on an https: page
 *   status       an HTTP error (see `status`)
 *   unreachable  the connection fails
 *   timeout      the connection never answers
 *   private      a failure reaching this computer or its network from a public page
 */
export async function probeServer(url, { fetch: plainFetch = (...args) => fetch(...args), page = globalThis.location, patience = PATIENCE } = {}) {
  const fetchImpl = (address, init) => fetchHeaders(plainFetch, address, init, patience);
  const target = new URL(url);
  const crossOrigin = !page || page.origin !== target.origin;
  const result = { url, crossOrigin, access: 'ok', status: undefined, size: undefined, head: undefined };

  if (page?.protocol === 'https:' && target.protocol === 'http:' && !isLocal(target.hostname)) {
    return { ...result, access: 'mixed' };
  }

  let response;
  try {
    response = await fetchImpl(url, { headers: { Range: `bytes=0-${FIRST_BYTES - 1}` } });
  } catch (error) {
    if (error?.name === 'TimeoutError') return { ...result, access: 'timeout' };
    const access = await explainFailure(url, fetchImpl);
    const blocked = access === 'unreachable' && isPrivate(target.hostname) && page && !isPrivate(page.hostname);
    return { ...result, access: blocked ? 'private' : access };
  }
  result.status = response.status;
  result.contentType = response.headers.get('content-type') ?? undefined;

  if (response.status === 206) {
    const contentRange = response.headers.get('content-range');
    result.sizeHidden = contentRange === null;
    result.size = parseTotal(contentRange);
    drop(response);
  } else if (response.status === 200) {
    const length = Number(response.headers.get('content-length')) || undefined;
    result.size = length;
    // A file smaller than the first range may legitimately come back whole.
    result.access = 'no-range';
    if (length !== undefined && length <= WHOLE_FILE_LIMIT) {
      result.whole = await response.blob();
      result.size = result.whole.size;
    } else {
      drop(response);
    }
  } else {
    drop(response);
    return { ...result, access: 'status' };
  }

  try {
    const head = await fetchImpl(url, { method: 'HEAD' });
    result.head = { ok: head.ok, status: head.status };
    if (result.size === undefined && head.ok) {
      result.size = Number(head.headers.get('content-length')) || undefined;
    }
  } catch {
    result.head = { ok: false, status: undefined };
  }
  return result;
}

async function explainFailure(url, fetchImpl) {
  // Would it have worked without the Range header?
  try {
    const plain = await fetchImpl(url, {});
    drop(plain); // headers are enough; don't download a slide
    return plain.ok ? 'range-header' : 'cors';
  } catch {
    // Keep going.
  }
  // An opaque answer proves the server is there and that CORS is what hides it.
  // HEAD, because a no-cors GET can't carry Range and would fetch the lot.
  try {
    await fetchImpl(url, { method: 'HEAD', mode: 'no-cors' });
    return 'cors';
  } catch {
    return 'unreachable';
  }
}
