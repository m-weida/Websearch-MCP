import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, test } from "node:test";

import { searchWithBrave } from "../src/providers/brave.js";
import { DuckDuckGoSearchError } from "../src/providers/duckduckgo.js";
import { describeSearchError, handleWebSearch } from "../src/tools/search.js";
import { withTestServer } from "./helpers/http-server.js";

const originalBraveApiKey = process.env.BRAVE_API_KEY;
const originalBraveEndpoint = process.env.BRAVE_ENDPOINT;

function restoreBraveEnv(): void {
  if (originalBraveApiKey === undefined) {
    delete process.env.BRAVE_API_KEY;
  } else {
    process.env.BRAVE_API_KEY = originalBraveApiKey;
  }

  if (originalBraveEndpoint === undefined) {
    delete process.env.BRAVE_ENDPOINT;
  } else {
    process.env.BRAVE_ENDPOINT = originalBraveEndpoint;
  }
}

function getTextContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const [contentItem] = result.content;
  assert.equal(contentItem?.type, "text");
  return contentItem.text ?? "";
}

afterEach(() => {
  restoreBraveEnv();
});

test("searchWithBrave maps, trims, filters, and limits response entries", async () => {
  await withTestServer(
    (request, response) => {
      const requestUrl = new URL(request.url ?? "/", "http://localhost");

      assert.equal(requestUrl.pathname, "/search");
      assert.equal(requestUrl.searchParams.get("q"), "copilot testing");
      assert.equal(requestUrl.searchParams.get("count"), "2");
      assert.equal(request.headers["x-subscription-token"], "local-test-key");

      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          web: {
            results: [
              {
                title: "  Result A  ",
                url: "  https://example.com/a  ",
                description: "  Description A  ",
              },
              {
                title: "No URL",
                description: "Should be ignored",
              },
              {
                url: " https://example.com/b ",
              },
            ],
          },
        }),
      );
    },
    async (baseUrl) => {
      process.env.BRAVE_ENDPOINT = `${baseUrl}/search`;

      const results = await searchWithBrave("copilot testing", 2, "local-test-key");

      assert.deepEqual(results, [
        {
          title: "Result A",
          url: "https://example.com/a",
          description: "Description A",
        },
        {
          title: "Untitled",
          url: "https://example.com/b",
          description: "No description provided.",
        },
      ]);
    },
  );
});

test("searchWithBrave rejects invalid provider JSON payloads", async () => {
  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end("this is not json");
    },
    async (baseUrl) => {
      process.env.BRAVE_ENDPOINT = `${baseUrl}/search`;

      await assert.rejects(
        () => searchWithBrave("copilot", 1, "local-test-key"),
        /Brave returned invalid JSON/,
      );
    },
  );
});

test("handleWebSearch returns formatted Brave results", async () => {
  await withTestServer(
    (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Result One",
                url: "https://example.com/one",
                description: "A useful snippet",
              },
            ],
          },
        }),
      );
    },
    async (baseUrl) => {
      process.env.BRAVE_ENDPOINT = `${baseUrl}/search`;
      process.env.BRAVE_API_KEY = "local-test-key";

      const result = await handleWebSearch({
        query: "copilot",
        count: 1,
        provider: "brave",
      });

      const text = getTextContent(result);
      assert.equal(text, "[1] Result One\nURL: https://example.com/one\nSnippet: A useful snippet");
    },
  );
});

test("handleWebSearch reports provider HTTP failures as tool text errors", async () => {
  await withTestServer(
    (_request, response) => {
      response.statusCode = 503;
      response.end();
    },
    async (baseUrl) => {
      process.env.BRAVE_ENDPOINT = `${baseUrl}/search`;
      process.env.BRAVE_API_KEY = "local-test-key";

      const result = await handleWebSearch({
        query: "copilot",
        count: 1,
        provider: "brave",
      });

      assert.equal(getTextContent(result), "Error: Brave request failed with HTTP 503");
    },
  );
});

test("handleWebSearch explains how to search without a Brave key", async () => {
  delete process.env.BRAVE_API_KEY;

  const text = getTextContent(await handleWebSearch({ query: "copilot", provider: "brave" }));

  assert.match(text, /^Error: .*BRAVE_API_KEY.*SEARCH_PROVIDER=auto/);
});

test("the example configuration works without a Brave key", async () => {
  const example = await readFile(new URL("../.env.example", import.meta.url), "utf8");

  assert.match(example, /^BRAVE_API_KEY=$/m);
  assert.match(example, /^SEARCH_PROVIDER=auto$/m);
});

test("describeSearchError suggests a Brave key only when none is set", () => {
  const error = new DuckDuckGoSearchError("DuckDuckGo request failed: blocked");

  assert.match(describeSearchError(error, undefined), /blocked.*Set BRAVE_API_KEY/);
  assert.doesNotMatch(describeSearchError(error, "key"), /BRAVE_API_KEY/);
});
