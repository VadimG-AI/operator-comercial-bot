import type { ConversationFacts } from "./conversationState.js";
import type { PriceListOffer, SellerOffer } from "./catalog.js";

export const sourcePriority = [
  "entry_offer",
  "approved_catalog",
  "conversation_memory",
  "skin_look_rules",
  "prior_orders",
] as const;

export interface SellerRule {
  sourceId: string;
  text: string;
}

export interface PriorOrderFact {
  sourceId: string;
  sku?: string;
  fact: string;
}

export interface ContextInput {
  facts: ConversationFacts;
  entryOffers: readonly SellerOffer[];
  catalogOffers: readonly SellerOffer[];
  rules: readonly SellerRule[];
  priorOrders: readonly PriorOrderFact[];
  allowedSkus?: readonly string[];
  variantLabels?: Readonly<Record<string, string>>;
  priceList?: readonly PriceListOffer[];
  productDescription?: string;
}

export interface SellerContext {
  facts: ConversationFacts;
  sourcePriority: typeof sourcePriority;
  selectedOffer?: SellerOffer;
  availableOffers?: readonly SellerOffer[];
  rules: readonly SellerRule[];
  priorOrders: readonly PriorOrderFact[];
  sourceIds: string[];
  allowedSkus: string[];
  variantLabels?: Readonly<Record<string, string>>;
  priceList?: readonly PriceListOffer[];
  productDescription?: string;
  handoffReason?: "contradictory_offer";
}

function relevantOffers(
  offers: readonly SellerOffer[],
  facts: ConversationFacts,
): SellerOffer[] {
  const sku = facts.knownOrder.productSku;
  const quantity = facts.knownOrder.quantity;
  return offers.filter(
    (offer) =>
      (sku === undefined || offer.sku === sku) &&
      (quantity === undefined || offer.quantity === quantity),
  );
}

function chooseAtPriority(
  offers: readonly SellerOffer[],
  facts: ConversationFacts,
): {
  selected?: SellerOffer;
  availableOffers: SellerOffer[];
  contradiction: boolean;
} {
  const relevant = relevantOffers(offers, facts);
  if (relevant.length === 0) {
    return { availableOffers: [], contradiction: false };
  }
  const byOfferKey = new Map<string, Set<number>>();
  for (const offer of relevant) {
    const key = `${offer.sku}:${offer.quantity}`;
    const prices = byOfferKey.get(key) ?? new Set<number>();
    prices.add(offer.price);
    byOfferKey.set(key, prices);
  }
  if ([...byOfferKey.values()].some((prices) => prices.size > 1)) {
    return { availableOffers: [], contradiction: true };
  }

  const relevantSkus = new Set(relevant.map((offer) => offer.sku));
  if (facts.knownOrder.productSku === undefined && relevantSkus.size > 1) {
    const termsBySku = new Map<string, string[]>();
    for (const offer of relevant) {
      const terms = termsBySku.get(offer.sku) ?? [];
      terms.push(`${offer.quantity}:${offer.price}`);
      termsBySku.set(offer.sku, terms);
    }
    const normalizedTerms = [...termsBySku.values()].map((terms) =>
      [...terms].sort().join("|"),
    );
    if (new Set(normalizedTerms).size > 1) {
      return { availableOffers: [], contradiction: true };
    }
    return { availableOffers: relevant, contradiction: false };
  }
  const selected = relevant[0]!;
  return { selected, availableOffers: [selected], contradiction: false };
}

export function buildSellerContext(input: ContextInput): SellerContext {
  const entry = chooseAtPriority(input.entryOffers, input.facts);
  const catalog =
    entry.selected === undefined &&
    entry.availableOffers.length === 0 &&
    !entry.contradiction
      ? chooseAtPriority(input.catalogOffers, input.facts)
      : { availableOffers: [], contradiction: false };
  const contradiction = entry.contradiction || catalog.contradiction;
  const selectedOffer = entry.selected ?? catalog.selected;
  const availableOffers =
    entry.availableOffers.length > 0 ? entry.availableOffers : catalog.availableOffers;
  const context: SellerContext = {
    facts: input.facts,
    sourcePriority,
    availableOffers,
    rules: input.rules,
    priorOrders: input.priorOrders,
    sourceIds: [
      ...new Set([
        ...availableOffers.map((offer) => offer.sourceId),
        ...(input.priceList ?? []).map((offer) => offer.sourceId),
        ...input.rules.map((rule) => rule.sourceId),
        ...input.priorOrders.map((order) => order.sourceId),
      ]),
    ],
    allowedSkus: [
      ...new Set([
        ...(input.allowedSkus ?? []),
        ...input.entryOffers.map((offer) => offer.sku),
        ...input.catalogOffers.map((offer) => offer.sku),
      ]),
    ],
    variantLabels: input.variantLabels ?? {},
  };
  if (selectedOffer !== undefined) context.selectedOffer = selectedOffer;
  if (input.priceList !== undefined && input.priceList.length > 0) {
    context.priceList = input.priceList;
  }
  if (input.productDescription !== undefined) {
    context.productDescription = input.productDescription;
  }
  if (contradiction) context.handoffReason = "contradictory_offer";
  return context;
}
