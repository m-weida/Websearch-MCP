import { isAscii, isUtf8 } from "node:buffer";

import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";

import { isPublicAddress } from "./address.js";
import { downloadPage } from "./download.js";

export class ReadabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReadabilityError";
  }
}

export type ExtractResult = {
  title: string;
  markdown: string;
  sourceUrl: string;
  truncated: boolean;
};

function collapseBlankLines(markdown: string): string {
  return markdown.replace(/\n{3,}/g, "\n\n").trim();
}

function truncateAtParagraphBoundary(
  markdown: string,
  maxLength: number,
): { content: string; truncated: boolean } {
  if (markdown.length <= maxLength) {
    return { content: markdown, truncated: false };
  }

  const cutPoint = markdown.lastIndexOf("\n\n", maxLength);
  if (cutPoint > 0) {
    return { content: markdown.slice(0, cutPoint).trimEnd(), truncated: true };
  }

  return { content: markdown.slice(0, maxLength).trimEnd(), truncated: true };
}

/**
 * Choose the character set, or none to let jsdom look for a declaration in the
 * document. On its own, jsdom would read undeclared UTF-8 as Windows-1252.
 */
function detectCharset(body: Buffer, declared: string | undefined): string | undefined {
  if (declared) {
    try {
      return new TextDecoder(declared).encoding;
    } catch {
      // Unknown name: treat it like a missing one.
    }
  }

  return isUtf8(body) && !isAscii(body) ? "utf-8" : undefined;
}

export async function extractReadableMarkdown(
  url: string,
  timeoutMs: number,
  maxLength: number,
  isAllowedAddress: (address: string) => boolean = isPublicAddress,
): Promise<ExtractResult> {
  const page = await downloadPage(url, { timeoutMs, isAllowedAddress });
  const charset = detectCharset(page.body, page.charset);
  const dom = new JSDOM(page.body, {
    url: page.url,
    contentType: charset ? `text/html; charset=${charset}` : "text/html",
  });
  const readable = new Readability(dom.window.document).parse();

  if (!readable?.content) {
    throw new ReadabilityError("Could not extract content from page");
  }

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  });

  const markdown = collapseBlankLines(turndown.turndown(readable.content));
  const truncatedResult = truncateAtParagraphBoundary(markdown, maxLength);

  return {
    title: readable.title?.trim() || "Untitled",
    markdown: truncatedResult.content,
    sourceUrl: page.url,
    truncated: truncatedResult.truncated,
  };
}
