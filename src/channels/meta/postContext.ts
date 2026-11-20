import { productPageUrlFromText } from "../../ai/productPage.js";
import type { MetaGraphClientConfig } from "./client.js";

export type MetaPostContext = {
  title: string;
  landingUrl?: string;
  sourceId: string;
};

export type MetaPostContextOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type GraphAttachment = {
  title?: unknown;
  description?: unknown;
  url?: unknown;
  target?: { url?: unknown };
  subattachments?: { data?: GraphAttachment[] };
};

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function flatten(attachments: readonly GraphAttachment[]): GraphAttachment[] {
  return attachments.flatMap((attachment) => [
    attachment,
    ...flatten(attachment.subattachments?.data ?? []),
  ]);
}

function unwrapFacebookRedirect(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === "l.facebook.com") {
      return url.searchParams.get("u") ?? url.searchParams.get("href") ?? value;
    }
  } catch {
    // The product-page validator below rejects malformed values.
  }
  return value;
}

export async function fetchMetaPostContext(
  config: MetaGraphClientConfig,
  postId: string,
  options: MetaPostContextOptions = {},
): Promise<MetaPostContext> {
  const normalizedPostId = postId.trim();
  if (normalizedPostId.length === 0) throw new Error("Meta post ID is required");
  const graphPostId = /^\d+$/u.test(normalizedPostId)
    ? `${config.pageId}_${normalizedPostId}`
    : normalizedPostId;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const url = new URL(
      `https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(graphPostId)}`,
    );
    url.searchParams.set(
      "fields",
      "message,attachments{title,description,url,target,subattachments{title,description,url,target}}",
    );
    const response = await (options.fetchImpl ?? globalThis.fetch)(url, {
      headers: {
        Authorization: `Bearer ${config.pageAccessToken.trim()}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Meta post context failed with HTTP ${response.status}`);
    const document = (await response.json()) as {
      message?: unknown;
      attachments?: { data?: GraphAttachment[] };
    };
    const attachments = flatten(document.attachments?.data ?? []);
    const message = nonEmpty(document.message) ?? "";
    const title = attachments.map((attachment) => nonEmpty(attachment.title)).find(Boolean)
      ?? message.split(/\r?\n/u)[0]?.trim()
      ?? "";
    const candidates = [
      ...attachments.flatMap((attachment) => [
        nonEmpty(attachment.target?.url),
        nonEmpty(attachment.url),
        nonEmpty(attachment.description),
      ]),
      message,
    ].filter((value): value is string => value !== undefined && value.length > 0);
    const landingUrl = candidates
      .map(unwrapFacebookRedirect)
      .map(productPageUrlFromText)
      .find((value) => value !== undefined);
    return {
      title,
      ...(landingUrl === undefined ? {} : { landingUrl }),
      sourceId: `meta-post:${normalizedPostId}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}
