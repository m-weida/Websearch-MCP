import { isUtf8 } from "node:buffer";
import { lookup as dnsLookup } from "node:dns";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { MIMEType } from "node:util";
import {
  brotliDecompressSync,
  constants,
  gunzipSync,
  inflateRawSync,
  inflateSync,
} from "node:zlib";

export class FetchTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FetchTimeoutError";
  }
}

export class FetchHttpStatusError extends Error {
  status: number;

  constructor(status: number) {
    super(`Page returned HTTP ${status}`);
    this.name = "FetchHttpStatusError";
    this.status = status;
  }
}

export class BlockedAddressError extends Error {
  constructor(host: string) {
    super(
      `${host} is a private or local address. Set FETCH_ALLOW_PRIVATE_ADDRESSES=true to allow it.`,
    );
    this.name = "BlockedAddressError";
  }
}

class PageTooLargeError extends Error {
  constructor() {
    super(`Page is larger than ${MAX_MEGABYTES} MB`);
    this.name = "PageTooLargeError";
  }
}

export type DownloadOptions = {
  timeoutMs: number;
  /** Decides which IP addresses may be contacted. */
  isAllowedAddress: (address: string) => boolean;
};

export type Download = {
  body: Buffer;
  /** Address of the page after all redirects. */
  url: string;
  /** Character set from the Content-Type header, if any. */
  charset: string | undefined;
};

const USER_AGENT = "Mozilla/5.0 (compatible; MCPWebSearch/1.0)";
const MAX_REDIRECTS = 20;
const MAX_MEGABYTES = 5;
const MAX_BYTES = MAX_MEGABYTES * 1024 * 1024;
const MAX_ENCODINGS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Download a text page.
 *
 * The URL usually comes from a language model that has read untrusted pages, so
 * it must not be able to reach local services. Every address is checked when
 * the connection is made. This also covers redirects and host names that
 * resolve to a different address the second time.
 */
export async function downloadPage(url: string, options: DownloadOptions): Promise<Download> {
  const signal = AbortSignal.timeout(options.timeoutMs);

  try {
    let current = new URL(url);

    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      const response = await request(current, options.isAllowedAddress, signal);
      const status = response.statusCode ?? 0;

      if (REDIRECT_STATUSES.has(status) && response.headers.location) {
        response.destroy();
        current = new URL(decodeHeader(response.headers.location), current);
        continue;
      }

      if (status < 200 || status > 299) {
        response.destroy();
        throw new FetchHttpStatusError(status);
      }

      const charset = checkContentType(response);
      const body = await readBody(response);
      // Without a Content-Length, an aborted download looks like a complete one.
      signal.throwIfAborted();
      return { body: decompress(body, response), url: current.href, charset };
    }

    throw new Error(`More than ${MAX_REDIRECTS} redirects`);
  } catch (error) {
    if (signal.aborted) {
      throw new FetchTimeoutError(`Request timed out after ${options.timeoutMs}ms`);
    }
    throw error;
  }
}

function request(
  url: URL,
  isAllowedAddress: DownloadOptions["isAllowedAddress"],
  signal: AbortSignal,
): Promise<IncomingMessage> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs are supported");
  }

  // Node.js connects to literal addresses directly, without calling lookup.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isAllowedAddress(host)) {
    throw new BlockedAddressError(host);
  }

  const { get } = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    get(url, {
      agent: false,
      headers: {
        accept: "text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.5",
        "accept-encoding": "gzip, br",
        "user-agent": USER_AGENT,
      },
      lookup: createLookup(isAllowedAddress),
      signal,
    })
      .on("response", resolve)
      .on("error", reject)
      // Covers replies without a response event, such as a protocol switch.
      .on("close", () => reject(new Error("Connection closed without a response")));
  });
}

/** A DNS lookup that only returns allowed addresses, so no other can be connected to. */
function createLookup(isAllowedAddress: DownloadOptions["isAllowedAddress"]): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error, []);
        return;
      }

      const allowed = addresses.filter(({ address }) => isAllowedAddress(address));
      const [first] = allowed;
      if (!first) {
        callback(new BlockedAddressError(hostname), []);
      } else if (options.all) {
        callback(null, allowed);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
}

/** Node.js reads headers as Latin-1, but servers also send unescaped UTF-8. */
function decodeHeader(value: string): string {
  const bytes = Buffer.from(value, "latin1");
  return isUtf8(bytes) ? bytes.toString("utf8") : value;
}

function checkContentType(response: IncomingMessage): string | undefined {
  const header = response.headers["content-type"];
  if (!header) {
    return undefined;
  }

  let type: MIMEType;
  try {
    type = new MIMEType(header);
  } catch {
    return undefined;
  }

  if (type.type !== "text" && !/^application\/(?:.+\+)?(?:xml|json)$/.test(type.essence)) {
    response.destroy();
    throw new Error(`Unsupported content type ${type.essence}`);
  }

  return type.params.get("charset") ?? undefined;
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;

  // Leaving the loop early also closes the connection.
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_BYTES) {
      throw new PageTooLargeError();
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

/** Undo the Content-Encoding. Like browsers, accept truncated data and ignore unknown names. */
function decompress(body: Buffer, response: IncomingMessage): Buffer {
  const encodings = (response.headers["content-encoding"] ?? "").toLowerCase().split(",");
  if (encodings.length > MAX_ENCODINGS) {
    throw new Error(`More than ${MAX_ENCODINGS} content encodings`);
  }

  const zlibOptions = { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: MAX_BYTES };
  const brotliOptions = {
    finishFlush: constants.BROTLI_OPERATION_FLUSH,
    maxOutputLength: MAX_BYTES,
  };

  try {
    return encodings.reduceRight((data, encoding) => {
      if (data.length === 0) {
        return data;
      }

      switch (encoding.trim()) {
        case "gzip":
        case "x-gzip":
          return gunzipSync(data, zlibOptions);
        case "br":
          return brotliDecompressSync(data, brotliOptions);
        case "deflate": {
          // Some servers leave out the zlib header, which starts with method 8.
          const hasHeader = ((data[0] ?? 0) & 0x0f) === 8;
          return hasHeader ? inflateSync(data, zlibOptions) : inflateRawSync(data, zlibOptions);
        }
        default:
          return data;
      }
    }, body);
  } catch (error) {
    if (error instanceof RangeError) {
      throw new PageTooLargeError();
    }
    throw error;
  }
}
