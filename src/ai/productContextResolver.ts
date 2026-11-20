import {
  catalogSearchResultForLine,
  getCatalogProduct,
  matchCatalogProducts,
  searchCatalog,
  type CatalogSearchResult,
} from "./catalogTools.js";
import type { ProductPageContext } from "./productPage.js";
import type { AdProductHint, CatalogLine } from "./sellerV3.js";
import type { SalesState } from "../conversation/salesState.js";

export type ResolvedProductContext = {
  primary: CatalogSearchResult | null;
  candidates: CatalogSearchResult[];
  sourceId: string | null;
  confidence: number;
};

export type ProductContextResolverInput = {
  message: string;
  catalog: readonly CatalogLine[];
  salesState?: SalesState;
  adProduct?: AdProductHint;
  adPage?: ProductPageContext;
};

const MAX_CANDIDATES = 5;

function ambiguous(candidates: readonly CatalogSearchResult[] = []): ResolvedProductContext {
  return {
    primary: null,
    candidates: candidates.slice(0, MAX_CANDIDATES),
    sourceId: null,
    confidence: 0,
  };
}

function selected(
  primary: CatalogSearchResult,
  candidates: readonly CatalogSearchResult[],
  sourceId: string,
  confidence: number,
): ResolvedProductContext {
  const limited = candidates.slice(0, MAX_CANDIDATES);
  return {
    primary,
    candidates: limited.some((candidate) => candidate.sku === primary.sku)
      ? limited
      : [primary, ...limited.slice(0, MAX_CANDIDATES - 1)],
    sourceId,
    confidence,
  };
}

function verifiedReferralProduct(
  catalog: readonly CatalogLine[],
  adProduct: AdProductHint,
): ResolvedProductContext | undefined {
  const lines = adProduct.skus
    .map((sku) => getCatalogProduct(catalog, sku))
    .filter((line): line is CatalogLine => line !== undefined)
    .filter((line, index, all) => all.findIndex((candidate) => candidate.sku === line.sku) === index);
  const primaryLine = lines[0];
  const sourceId = adProduct.sourceId.trim();
  if (primaryLine === undefined || sourceId.length === 0) return undefined;

  const candidates = lines
    .slice(0, MAX_CANDIDATES)
    .map((line) => ({
      ...catalogSearchResultForLine(line, adProduct.productName),
      title: adProduct.productName,
      sourceId,
    }));
  return selected(candidates[0]!, candidates, sourceId, 1);
}

function verifiedLandingProduct(
  catalog: readonly CatalogLine[],
  adPage: ProductPageContext,
): ResolvedProductContext | undefined {
  const sourceId = adPage.sourceId.trim();
  if (!sourceId.startsWith("landing:")) return undefined;

  const titleMatch = matchCatalogProducts(catalog, adPage.title, MAX_CANDIDATES);
  const titleProduct = titleMatch.titleMatches[0];
  if (titleMatch.titleMatches.length === 1 && titleProduct !== undefined) {
    return selected(titleProduct, [titleProduct], sourceId, 0.95);
  }

  const textCandidates = searchCatalog(catalog, adPage.text, MAX_CANDIDATES);
  if (textCandidates.length === 1) {
    return selected(textCandidates[0]!, textCandidates, sourceId, 0.85);
  }
  return undefined;
}

function persistedProduct(
  catalog: readonly CatalogLine[],
  state: SalesState | undefined,
): ResolvedProductContext | undefined {
  if (state?.productSku === null || state?.productSku === undefined) return undefined;

  const line = getCatalogProduct(catalog, state.productSku);
  if (line === undefined) return undefined;
  const primary = catalogSearchResultForLine(line);
  const sourceId = state.productSourceId?.trim() || line.sourceId;
  const confidence = state.productConfidence ?? 0.9;
  return selected(primary, [primary], sourceId, confidence);
}

export function resolveProductContext(
  input: ProductContextResolverInput,
): ResolvedProductContext {
  const currentMessageMatch = matchCatalogProducts(
    input.catalog,
    input.message,
    MAX_CANDIDATES,
  );

  if (currentMessageMatch.mentionsProduct) {
    const exactProduct = currentMessageMatch.titleMatches[0];
    if (currentMessageMatch.titleMatches.length === 1 && exactProduct !== undefined) {
      return selected(
        exactProduct,
        [exactProduct],
        exactProduct.sourceId,
        1,
      );
    }
    if (currentMessageMatch.titleMatches.length > 1) {
      return ambiguous(currentMessageMatch.titleMatches);
    }
    if (currentMessageMatch.candidates.length === 1) {
      const candidate = currentMessageMatch.candidates[0]!;
      return selected(candidate, [candidate], candidate.sourceId, 0.75);
    }
    return ambiguous(currentMessageMatch.candidates);
  }

  if (input.adProduct !== undefined) {
    const referralProduct = verifiedReferralProduct(input.catalog, input.adProduct);
    if (referralProduct !== undefined) return referralProduct;
  }

  if (input.adPage !== undefined) {
    const landingProduct = verifiedLandingProduct(input.catalog, input.adPage);
    if (landingProduct !== undefined) return landingProduct;
  }

  const storedProduct = persistedProduct(input.catalog, input.salesState);
  if (storedProduct !== undefined) return storedProduct;

  const candidates = searchCatalog(input.catalog, input.message, MAX_CANDIDATES);
  if (candidates.length === 1) {
    const candidate = candidates[0]!;
    return selected(candidate, candidates, candidate.sourceId, 0.7);
  }
  return ambiguous(candidates);
}
