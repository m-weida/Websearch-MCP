import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";

import { handleFetchPage } from "../src/tools/fetch.js";
import { FetchHttpStatusError } from "../src/utils/download.js";
import { extractReadableMarkdown } from "../src/utils/extract.js";
import { withRawServer, withTestServer } from "./helpers/http-server.js";

const allowAll = () => true;
const originalFetchTimeout = process.env.FETCH_TIMEOUT_MS;
const originalAllowPrivate = process.env.FETCH_ALLOW_PRIVATE_ADDRESSES;

function readablePage(body: string): string {
  return `<html><head><title>Doc</title></head><body><article>${body}</article></body></html>`;
}

function getTextContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const [contentItem] = result.content;
  assert.equal(contentItem?.type, "text");
  return contentItem.text ?? "";
}

// The test servers listen on 127.0.0.1, which is blocked by default.
beforeEach(() => {
  process.env.FETCH_ALLOW_PRIVATE_ADDRESSES = "true";
});

afterEach(() => {
  if (originalAllowPrivate === undefined) {
    delete process.env.FETCH_ALLOW_PRIVATE_ADDRESSES;
  } else {
    process.env.FETCH_ALLOW_PRIVATE_ADDRESSES = originalAllowPrivate;
  }

  if (originalFetchTimeout === undefined) {
    delete process.env.FETCH_TIMEOUT_MS;
  } else {
    process.env.FETCH_TIMEOUT_MS = originalFetchTimeout;
  }
});

test("extractReadableMarkdown parses readable html and preserves source URL", async () => {
  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`
        <!doctype html>
        <html>
          <head><title>Readable Doc</title></head>
          <body>
            <main>
              <article>
                <h1>Readable Heading</h1>
                <p>First paragraph in the article.</p>
                <p>Second paragraph in the article.</p>
              </article>
            </main>
          </body>
        </html>
      `);
    },
    async (baseUrl) => {
      const sourceUrl = `${baseUrl}/article`;
      const result = await extractReadableMarkdown(sourceUrl, 2_000, 8_000, allowAll);

      assert.equal(result.title, "Readable Doc");
      assert.equal(result.sourceUrl, sourceUrl);
      assert.equal(result.truncated, false);
      assert.match(result.markdown, /Readable Heading/);
      assert.match(result.markdown, /First paragraph in the article\./);
    },
  );
});

test("extractReadableMarkdown truncates long content at paragraph boundaries", async () => {
  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`
        <!doctype html>
        <html>
          <head><title>Truncation Doc</title></head>
          <body>
            <article>
              <p>Paragraph one has enough text to exceed a short max length quickly.</p>
              <p>Paragraph two should be dropped when truncating at a paragraph boundary.</p>
            </article>
          </body>
        </html>
      `);
    },
    async (baseUrl) => {
      const result = await extractReadableMarkdown(`${baseUrl}/truncate`, 2_000, 100, allowAll);

      assert.equal(result.truncated, true);
      assert.ok(result.markdown.length <= 100);
      assert.doesNotMatch(result.markdown, /Paragraph two should be dropped/);
    },
  );
});

test("extractReadableMarkdown throws typed status errors for non-OK responses", async () => {
  await withTestServer(
    (_request, response) => {
      response.statusCode = 418;
      response.end("teapot");
    },
    async (baseUrl) => {
      await assert.rejects(
        () => extractReadableMarkdown(`${baseUrl}/status`, 2_000, 8_000, allowAll),
        (error: unknown) => error instanceof FetchHttpStatusError && error.status === 418,
      );
    },
  );
});

test("handleFetchPage maps timeout and readability failures to user-facing errors", async () => {
  await withTestServer(
    (request, response) => {
      const requestUrl = new URL(request.url ?? "/", "http://localhost");

      if (requestUrl.pathname === "/slow") {
        setTimeout(() => {
          response.setHeader("content-type", "text/html; charset=utf-8");
          response.end("<html><body><article><p>Delayed content</p></article></body></html>");
        }, 1_200);
        return;
      }

      if (requestUrl.pathname === "/empty") {
        response.setHeader("content-type", "text/html; charset=utf-8");
        response.end("<html><head><title>Empty</title></head><body></body></html>");
        return;
      }

      response.statusCode = 404;
      response.end();
    },
    async (baseUrl) => {
      process.env.FETCH_TIMEOUT_MS = "1000";
      const timeoutResult = await handleFetchPage({
        url: `${baseUrl}/slow`,
        maxLength: 500,
      });

      assert.match(
        getTextContent(timeoutResult),
        /Error: Could not fetch URL .*Request timed out after 1000ms/,
      );

      process.env.FETCH_TIMEOUT_MS = "2000";
      const readabilityResult = await handleFetchPage({
        url: `${baseUrl}/empty`,
        maxLength: 500,
      });

      assert.equal(
        getTextContent(readabilityResult),
        "Error: Could not extract readable content from this page. It may be a SPA, login-gated, or media-only page.",
      );
    },
  );
});

test("handleFetchPage formats markdown output with title, source, and truncation note", async () => {
  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`
        <!doctype html>
        <html>
          <head><title>Formatting Doc</title></head>
          <body>
            <article>
              <h1>Formatting Heading</h1>
              <p>This is a long paragraph that makes the markdown exceed the requested maximum length.</p>
              <p>This second paragraph should be omitted in truncated output.</p>
            </article>
          </body>
        </html>
      `);
    },
    async (baseUrl) => {
      const result = await handleFetchPage({
        url: `${baseUrl}/format`,
        maxLength: 120,
      });

      const text = getTextContent(result);
      assert.match(text, /^# Formatting Doc\n\nSource: /);
      assert.match(text, /---/);
      assert.match(text, /\[Truncated to 120 characters\]$/);
      assert.doesNotMatch(text, /second paragraph should be omitted/i);
    },
  );
});

test("handleFetchPage never contacts local addresses by default, however they are written", async () => {
  delete process.env.FETCH_ALLOW_PRIVATE_ADDRESSES;
  let requests = 0;

  await withTestServer(
    (_request, response) => {
      requests += 1;
      response.setHeader("content-type", "text/html");
      response.end(readablePage("<p>internal secret</p>"));
    },
    async (baseUrl) => {
      const { port } = new URL(baseUrl);
      for (const host of ["127.0.0.1", "localhost", "2130706433", "0x7f.1", "[::ffff:127.0.0.1]"]) {
        const text = getTextContent(await handleFetchPage({ url: `http://${host}:${port}/` }));
        assert.match(text, /^Error: .*private or local address/, host);
      }
    },
  );

  assert.equal(requests, 0);
});

test("handleFetchPage rejects other protocols", async () => {
  const text = getTextContent(await handleFetchPage({ url: "file:///etc/passwd" }));
  assert.match(text, /^Error: .*Only http and https/);
});

test("handleFetchPage times out when the body stalls after the headers", async () => {
  process.env.FETCH_TIMEOUT_MS = "1000";

  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "text/html");
      response.write("<html><body><article><p>Started");
      setTimeout(() => response.end(" and finished late</p></article></body></html>"), 2_500);
    },
    async (baseUrl) => {
      const started = Date.now();
      const text = getTextContent(await handleFetchPage({ url: baseUrl }));

      assert.match(text, /^Error: .*timed out after 1000ms/);
      assert.ok(Date.now() - started < 2_000);
    },
  );
});

test("handleFetchPage limits the page size, also for compressed pages", async () => {
  const page = Buffer.from(readablePage(`<p>${"x".repeat(6 * 1024 * 1024)}</p>`));

  await withTestServer(
    (request, response) => {
      response.setHeader("content-type", "text/html");
      if (request.url === "/gzip") {
        response.setHeader("content-encoding", "gzip");
        response.end(gzipSync(page));
      } else {
        response.end(page);
      }
    },
    async (baseUrl) => {
      for (const path of ["/plain", "/gzip"]) {
        const text = getTextContent(await handleFetchPage({ url: `${baseUrl}${path}` }));
        assert.match(text, /^Error: .*larger than 5 MB/, path);
      }
    },
  );
});

test("handleFetchPage accepts textual content types and rejects binary ones", async () => {
  await withTestServer(
    (request, response) => {
      response.setHeader("content-type", decodeURIComponent((request.url ?? "").slice(1)));
      response.end(readablePage("<p>Some readable text</p>"));
    },
    async (baseUrl) => {
      const load = async (type: string) =>
        getTextContent(await handleFetchPage({ url: `${baseUrl}/${encodeURIComponent(type)}` }));

      for (const type of ["text/plain", "application/json", "application/rss+xml", "not a type"]) {
        assert.match(await load(type), /Some readable text/, type);
      }
      for (const type of ["application/pdf", "image/png", "application/octet-stream"]) {
        assert.match(await load(type), new RegExp(`^Error: .*${type}`), type);
      }
    },
  );
});

test("handleFetchPage follows redirects and resolves links against the final page", async () => {
  await withTestServer(
    (request, response) => {
      if (request.url === "/old") {
        response.statusCode = 302;
        response.setHeader("location", "/docs/new");
        response.end();
        return;
      }
      response.setHeader("content-type", "text/html");
      response.end(readablePage('<p>Moved text with a <a href="next">relative link</a>.</p>'));
    },
    async (baseUrl) => {
      const text = getTextContent(await handleFetchPage({ url: `${baseUrl}/old` }));
      assert.ok(text.includes(`Source: ${baseUrl}/docs/new`));
      assert.ok(text.includes(`(${baseUrl}/docs/next)`));
    },
  );
});

test("handleFetchPage decodes the page with the right character set", async () => {
  const text = "<p>Größe und Überblick</p>";
  const cases: Array<[contentType: string | undefined, body: Buffer]> = [
    ["text/html; charset=iso-8859-1", Buffer.from(readablePage(text), "latin1")],
    ["text/html; charset=utf-8", Buffer.from(readablePage(text))],
    // Without a usable charset, most pages are UTF-8.
    ["text/html", Buffer.from(readablePage(text))],
    ["text/plain", Buffer.from(readablePage(text))],
    [undefined, Buffer.from(readablePage(text))],
    ["text/html; charset=utf8mb4", Buffer.from(readablePage(text))],
    // The document declares it.
    ["text/html", Buffer.from(`<meta charset="iso-8859-1">${readablePage(text)}`, "latin1")],
  ];

  await withTestServer(
    (request, response) => {
      const [contentType, body] = cases[Number((request.url ?? "").slice(1))] ?? [];
      if (contentType) {
        response.setHeader("content-type", contentType);
      }
      response.end(body);
    },
    async (baseUrl) => {
      for (const [index, [contentType]] of cases.entries()) {
        const page = getTextContent(await handleFetchPage({ url: `${baseUrl}/${index}` }));
        assert.match(page, /Größe und Überblick/, `case ${index}: ${contentType}`);
      }
    },
  );
});

test("handleFetchPage decompresses pages the way browsers do", async () => {
  const page = Buffer.from(readablePage("<p>Compressed text</p>"));
  const gzip = gzipSync(page);
  const cases: Array<[encoding: string, body: Buffer]> = [
    ["gzip", gzip],
    ["br", brotliCompressSync(page)],
    ["deflate", deflateSync(page)],
    ["deflate", deflateRawSync(page)],
    ["gzip, br", brotliCompressSync(gzip)],
    ["gzip", gzip.subarray(0, -8)], // checksum missing
    ["utf-8", page], // not an encoding
  ];

  await withTestServer(
    (request, response) => {
      const [encoding, body] = cases[Number((request.url ?? "").slice(1))] ?? ["", page];
      response.setHeader("content-type", "text/html");
      response.setHeader("content-encoding", encoding);
      response.end(body);
    },
    async (baseUrl) => {
      for (const [index, [encoding]] of cases.entries()) {
        const text = getTextContent(await handleFetchPage({ url: `${baseUrl}/${index}` }));
        assert.match(text, /Compressed text/, `case ${index}: ${encoding}`);
      }
    },
  );
});

test("handleFetchPage does not return a page that stopped halfway", async () => {
  process.env.FETCH_TIMEOUT_MS = "1000";
  const start = `<html><body><article><p>${"First half. ".repeat(50)}</p>`;

  // Without a length, the end of the connection is the end of the page.
  await withRawServer(
    `HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n${start}`,
    async (baseUrl) => {
      const text = getTextContent(await handleFetchPage({ url: baseUrl }));
      assert.match(text, /^Error: .*timed out after 1000ms/);
    },
  );
});

test("handleFetchPage reports an unexpected protocol switch instead of hanging", async () => {
  await withRawServer(
    "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
    async (baseUrl) => {
      const text = getTextContent(await handleFetchPage({ url: baseUrl }));
      assert.match(text, /^Error: .*closed without a response/);
    },
  );
});

test("handleFetchPage always gives a reason when the connection fails", async () => {
  // Resolves to several addresses on most systems, which all refuse.
  const text = getTextContent(await handleFetchPage({ url: "http://localhost:9/" }));
  assert.match(text, /^Error: Could not fetch URL — \S+/);
});
