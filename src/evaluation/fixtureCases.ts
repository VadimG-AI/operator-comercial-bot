import type { SellerOffer } from "../ai/catalog.js";
import type { SellerRule } from "../ai/contextBuilder.js";
import type { DialogueCase } from "./runDialogue.js";

type SourceRecord = Record<string, string | number | null>;

export interface B02DialogueFixture {
  id: string;
  language: "RO" | "RU";
  type: string;
  context: string;
  skuRefs: string[];
  clientDialogue: string;
  expectedAction: string;
  expectedReply: string;
  handoff: "DA" | "NU" | "CONDIȚIONAT";
  passCriteria: string;
  forbiddenReply: string;
}

export interface CatalogFixture {
  offers: {
    productOffers: SellerOffer[];
    upsellRules: SourceRecord[];
  };
}

export interface PolicyFixture {
  policies: {
    usageBySku: SourceRecord[];
    claimControls: SourceRecord[];
    approvedResponses: SourceRecord[];
  };
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function contextSkus(value: string): string[] {
  return [...value.matchAll(/(?:[A-Z]{1,4}\d+(?:-\d+)?|\d{5,}(?:-\d+)?)/giu)].map(
    (match) => match[0]!,
  );
}

function recordMatches(record: SourceRecord, skus: readonly string[]): boolean {
  const searchable = [record.sku, record.conditie, record.blocare]
    .filter((value): value is string => typeof value === "string")
    .join(" ");
  return skus.some((sku) => searchable.includes(sku));
}

function compactRecord(record: SourceRecord, keys: readonly string[]): string {
  return keys
    .flatMap((key) => {
      const value = record[key];
      return value === null || value === undefined || value === ""
        ? []
        : [`${key}: ${String(value)}`];
    })
    .join(" | ");
}

function approvedRules(
  caseData: DialogueCase,
  catalog: CatalogFixture,
  policies: PolicyFixture,
): SellerRule[] {
  const skus = caseData.allowedSkus ?? [];
  const responseRules = policies.policies.approvedResponses
    .filter((record) => recordMatches(record, skus))
    .map((record) => ({
      sourceId: `approved:${String(record.id)}`,
      text: compactRecord(record, [
        "conditie",
        caseData.language === "RO" ? "romana" : "russkii",
        "regula_pentru_sistem",
      ]),
    }));
  const usageRules = policies.policies.usageBySku
    .filter((record) => recordMatches(record, skus))
    .map((record) => ({
      sourceId: `usage:${String(record.sku)}`,
      text: compactRecord(record, [
        "denumire_canonica",
        "instructiune_verificata",
        "regula_ai",
      ]),
    }));
  const upsellRules = catalog.offers.upsellRules
    .filter((record) => recordMatches(record, skus))
    .map((record) => ({
      sourceId: `upsell:${String(record.id)}`,
      text: compactRecord(record, ["conditie", "actiune", "status", "sursa"]),
    }));
  const claimRules = policies.policies.claimControls.map((record, index) => ({
    sourceId: `claim:${index + 1}`,
    text: compactRecord(record, ["categorie", "permis", "interzis", "actiune"]),
  }));
  return [...responseRules, ...usageRules, ...upsellRules, ...claimRules];
}

function attachKnowledge(
  caseData: DialogueCase,
  catalog: CatalogFixture,
  policies: PolicyFixture,
): DialogueCase {
  const skus = caseData.allowedSkus ?? [];
  return {
    ...caseData,
    catalogOffers: catalog.offers.productOffers.filter((offer) =>
      skus.includes(offer.sku),
    ),
    rules: approvedRules(caseData, catalog, policies),
  };
}

export function b02DialogueCase(input: B02DialogueFixture): DialogueCase {
  const allowedSkus = unique([...input.skuRefs, ...contextSkus(input.context)]);
  const messages = input.clientDialogue.split("|").map((raw) => {
    const value = raw.trim();
    return {
      role: /^(Client|Клиент):/u.test(value)
        ? ("customer" as const)
        : ("assistant" as const),
      text: value.replace(/^[^:]+:\s*/u, ""),
    };
  });
  const result: DialogueCase = {
    id: input.id,
    language: input.language,
    category: "b02",
    messages,
    knownOrder:
      input.skuRefs[0] === undefined
        ? {}
        : { productSku: input.skuRefs[0], quantity: 1 },
    allowedSkus,
    ...(input.handoff === "CONDIȚIONAT"
      ? {}
      : { expectedHandoff: input.handoff === "DA" }),
  };
  if (input.handoff === "DA") result.expectedAction = "handoff";
  return result;
}

export function buildEvaluationCases(
  b02: readonly B02DialogueFixture[],
  extended: readonly DialogueCase[],
  catalog: CatalogFixture,
  policies: PolicyFixture,
): DialogueCase[] {
  return [
    ...b02.map(b02DialogueCase),
    ...extended.map((item) => ({ ...item })),
  ].map((item) => attachKnowledge(item, catalog, policies));
}
