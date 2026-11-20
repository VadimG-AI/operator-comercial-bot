import {
  FORBIDDEN,
  MEDICAL,
  SINGLE_UNIT_DELIVERY_FEE_LEI,
  type AdProductHint,
  type CatalogLine,
} from "./sellerV3.js";
import type { DecisionValidationIssue } from "./types.js";

// Verificare deterministă a textului V4 înainte să devină trimisibil.
// Verifică doar fapte (preț, cuvinte interzise, afirmații medicale, SKU intern, linkuri, limbă),
// nu formularea. Orice abatere trimite conversația la operator; modelul nu este reapelat.

export type SellerV4ReplyValidationInput = {
  replyText: string;
  language: "RO" | "RU";
  sku: string | null;
  catalog: readonly CatalogLine[];
  offerProduct?: AdProductHint;
  pagePrices?: readonly number[];
};

const PRICE_IN_TEXT = /(\d[\d ]*)\s*(?:lei|leu|mdl|лей|леев|лея)(?!\p{L})/giu;
const LINK = /\b(?:https?:\/\/|www\.)[^\s]+/giu;
const ALLOWED_LINK_HOST = /^(?:https?:\/\/)?(?:www\.)?(?:[a-z0-9-]+\.)*skin-look\.com(?:[/?#]|$)/iu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function allowedPricesV4(input: SellerV4ReplyValidationInput): Set<number> {
  const prices = new Set<number>([SINGLE_UNIT_DELIVERY_FEE_LEI]);
  const offerSets: Array<Array<{ price: number; deliveryIncluded: boolean }>> = [];
  if (input.offerProduct !== undefined) {
    offerSets.push(input.offerProduct.offers);
    for (const price of input.offerProduct.extraPrices ?? []) prices.add(price);
    for (const bundle of input.offerProduct.bundles ?? []) prices.add(bundle.total);
  }
  for (const price of input.pagePrices ?? []) prices.add(price);
  for (const line of input.catalog) {
    if (input.sku === null || line.sku === input.sku) offerSets.push(line.offers);
  }
  for (const offers of offerSets) {
    for (const offer of offers) {
      prices.add(offer.price);
      if (!offer.deliveryIncluded) prices.add(offer.price + SINGLE_UNIT_DELIVERY_FEE_LEI);
    }
  }
  return prices;
}

export function validateSellerV4Reply(
  input: SellerV4ReplyValidationInput,
): DecisionValidationIssue[] {
  const text = input.replyText;
  const issues: DecisionValidationIssue[] = [];
  if (text.trim().length === 0) return issues;

  if (FORBIDDEN.test(text)) issues.push({ code: "playbook_forbidden_word", detail: "replyText" });
  if (MEDICAL.test(text)) issues.push({ code: "medical_claim", detail: "replyText" });

  for (const line of input.catalog) {
    const pattern = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escapeRegExp(line.sku)}($|[^\\p{L}\\p{N}])`,
      "u",
    );
    if (pattern.test(text)) issues.push({ code: "internal_sku_exposed", detail: line.sku });
  }

  const allowed = allowedPricesV4(input);
  for (const match of text.matchAll(PRICE_IN_TEXT)) {
    const value = Number(match[1]!.replace(/\s/g, ""));
    if (!allowed.has(value)) issues.push({ code: "unsupported_price", detail: String(value) });
  }

  for (const match of text.matchAll(LINK)) {
    if (!ALLOWED_LINK_HOST.test(match[0])) {
      issues.push({ code: "unapproved_link", detail: "replyText" });
    }
  }

  const cyrillic = (text.match(/[Ѐ-ӿ]/gu) ?? []).length;
  const latin = (text.match(/[a-zăâîșşțţ]/giu) ?? []).length;
  if (input.language === "RU" && cyrillic === 0 && latin > 0) {
    issues.push({ code: "language_mismatch", detail: "expected_RU" });
  }
  if (input.language === "RO" && cyrillic > latin) {
    issues.push({ code: "language_mismatch", detail: "expected_RO" });
  }
  return issues;
}
