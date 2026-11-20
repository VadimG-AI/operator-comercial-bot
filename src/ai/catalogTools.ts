import type { CatalogLine } from "./sellerV3.js";

const STOP_WORDS = new Set([
  "a", "al", "ale", "cu", "de", "din", "este", "la", "o", "pentru", "si", "sau", "un", "una",
  "ce", "care", "cat", "costa", "pret", "pretul", "vreau", "aveti",
  "и", "в", "для", "из", "на", "с", "что", "это", "цена", "сколько", "есть",
]);

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("ro-MD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokens(value: string): string[] {
  return [...new Set(normalize(value).split(/\s+/u).filter((token) => token.length >= 2 && !STOP_WORDS.has(token)))];
}

function excerpt(description: string, queryTokens: readonly string[]): string {
  const compact = description.replace(/\s+/gu, " ").trim();
  if (compact.length <= 240) return compact;
  const normalized = normalize(compact);
  const firstMatch = queryTokens
    .map((token) => normalized.indexOf(token))
    .filter((index) => index >= 0)
    .sort((left, right) => left - right)[0];
  if (firstMatch === undefined) return `${compact.slice(0, 237)}...`;
  const start = Math.max(0, firstMatch - 70);
  return `${start > 0 ? "..." : ""}${compact.slice(start, start + 234)}...`;
}

export type CatalogSearchResult = {
  sku: string;
  title: string;
  summary: string;
  sourceId: string;
};

export type CatalogProductMatches = {
  mentionsProduct: boolean;
  titleMatches: CatalogSearchResult[];
  candidates: CatalogSearchResult[];
};

export function catalogSearchResultForLine(
  line: CatalogLine,
  query = "",
): CatalogSearchResult {
  return {
    sku: line.sku,
    title: line.title,
    summary: excerpt(line.description ?? "", tokens(query)),
    sourceId: line.descriptionSourceId ?? line.sourceId,
  };
}

export function matchCatalogProducts(
  catalog: readonly CatalogLine[],
  query: string,
  limit = 5,
): CatalogProductMatches {
  const queryTokens = tokens(query);
  const normalizedLimit = Math.max(1, Math.min(limit, 5));
  if (queryTokens.length === 0) {
    return { mentionsProduct: false, titleMatches: [], candidates: [] };
  }

  const catalogTitleTokens = new Set(catalog.flatMap((line) => tokens(line.title)));
  const mentionedTokens = queryTokens.filter((token) => catalogTitleTokens.has(token));
  const titleMatches = mentionedTokens.length === 0
    ? []
    : catalog
        .filter((line) => {
          const titleTokens = new Set(tokens(line.title));
          return queryTokens.every((token) => titleTokens.has(token));
        })
        .map((line) => catalogSearchResultForLine(line, query));

  return {
    mentionsProduct: mentionedTokens.length > 0,
    titleMatches,
    candidates: searchCatalog(catalog, query, normalizedLimit),
  };
}

export function searchCatalog(catalog: readonly CatalogLine[], query: string, limit = 8): CatalogSearchResult[] {
  const normalizedQuery = normalize(query);
  const queryTokens = tokens(query);
  if (normalizedQuery.length === 0 || queryTokens.length === 0) return [];

  return catalog
    .map((line) => {
      const title = normalize(line.title);
      const description = normalize(line.description ?? "");
      const sku = normalize(line.sku);
      let score = 0;
      if (sku === normalizedQuery) score += 200;
      if (title === normalizedQuery) score += 140;
      if (title.includes(normalizedQuery)) score += 90;
      if (description.includes(normalizedQuery)) score += 35;
      for (const token of queryTokens) {
        if (title.split(" ").includes(token)) score += 30;
        else if (title.includes(token)) score += 18;
        if (description.includes(token)) score += 5;
      }
      return { line, score };
    })
    .filter((candidate) => candidate.score > 0)
    .sort((left, right) => right.score - left.score || left.line.title.localeCompare(right.line.title, "ro"))
    .slice(0, Math.max(1, Math.min(limit, 12)))
    .map(({ line }) => catalogSearchResultForLine(line, query));
}

export function getCatalogProduct(catalog: readonly CatalogLine[], sku: string): CatalogLine | undefined {
  const normalizedSku = normalize(sku);
  return catalog.find((line) => normalize(line.sku) === normalizedSku);
}
