export type ProductPageContext = {
  url: string;
  title: string;
  text: string;
  prices: number[];
  sourceId: string;
};

export type ProductPageReaderOptions = {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
};

function allowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "skin-look.com" || host.endsWith(".skin-look.com") || host.endsWith(".vercel.app");
}

function checkedUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("product_page_https_required");
  if (!allowedHost(url.hostname)) throw new Error("product_page_host_not_allowed");
  return url;
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ",
    ă: "ă", â: "â", î: "î", ș: "ș", ş: "ş", ț: "ț", ţ: "ţ",
  };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-zA-Zăâîșşțţ]+);/gu, (full, entity: string) => {
    if (entity.startsWith("#x")) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith("#")) return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    return named[entity] ?? full;
  });
}

function attribute(tag: string, name: string): string | undefined {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "iu"));
  return match?.[1];
}

function visiblePageText(html: string): { title: string; text: string } {
  const title = decodeEntities(html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu)?.[1] ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  const description = [...html.matchAll(/<meta\b[^>]*>/giu)]
    .find((match) => /(?:name|property)\s*=\s*["'](?:description|og:description)["']/iu.test(match[0]))?.[0];
  const descriptionText = description === undefined ? "" : decodeEntities(attribute(description, "content") ?? "");
  const withoutHidden = html
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/giu, " ")
    .replace(/<!--([\s\S]*?)-->/gu, " ");
  const bodyText = decodeEntities(withoutHidden.replace(/<[^>]+>/gu, "\n"))
    .split(/\r?\n/gu)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return {
    title,
    text: [title, descriptionText.trim(), bodyText]
      .filter((value, index, values) => value.length > 0 && values.indexOf(value) === index)
      .join("\n")
      .slice(0, 12_000),
  };
}

export function productPageUrlFromText(text: string): string | undefined {
  const match = text.match(/(?:Link produs:\s*)?(https:\/\/[^\s<>"']+)/iu);
  if (match?.[1] === undefined) return undefined;
  try {
    return checkedUrl(match[1]).toString();
  } catch {
    return undefined;
  }
}

export async function fetchProductPageContext(
  value: string,
  options: ProductPageReaderOptions = {},
): Promise<ProductPageContext> {
  const requested = checkedUrl(value);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await (options.fetchImpl ?? globalThis.fetch)(requested, {
      headers: { Accept: "text/html,application/xhtml+xml" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`product_page_fetch_failed:${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/html")) throw new Error("product_page_not_html");
    const finalUrl = checkedUrl(response.url.length > 0 ? response.url : requested.toString());
    const html = await response.text();
    const maxBytes = options.maxBytes ?? 500_000;
    if (Buffer.byteLength(html, "utf8") > maxBytes) throw new Error("product_page_too_large");
    const page = visiblePageText(html);
    const prices = [...new Set(
      [...page.text.matchAll(/\b(\d{2,4}(?:[.,]\d{1,2})?)\s*(?:lei|mdl)\b/giu)]
        .map((match) => Number(match[1]!.replace(",", ".")))
        .filter(Number.isFinite),
    )].sort((left, right) => left - right);
    return {
      url: finalUrl.toString(),
      title: page.title,
      text: page.text,
      prices,
      sourceId: `landing:${finalUrl.hostname}${finalUrl.pathname}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}
