import type { RuntimeKnowledge } from "../ai/runtimeKnowledge.js";
import type { Catalog, CatalogItem } from "./types.js";

export function buildOrderCatalog(knowledge: RuntimeKnowledge): Catalog {
  const catalog: Map<string, CatalogItem> = new Map();

  for (const product of knowledge.products) {
    if (product.status !== "active") continue;
    const productOffers = knowledge.offers.filter(
      (offer) => offer.sku === product.sku && offer.status === "active",
    );
    const offers = new Map<number, number>();
    for (const offer of productOffers) {
      const existingPrice = offers.get(offer.quantity);
      if (existingPrice !== undefined && existingPrice !== offer.price) {
        throw new Error(
          `conflicting_order_catalog_offer:${product.sku}:${offer.quantity}`,
        );
      }
      offers.set(offer.quantity, offer.price);
    }
    if (offers.size > 0) catalog.set(product.sku, { sku: product.sku, name: product.name, offers });
  }

  // Ofertele aprobate pe reclame (inclusiv rândurile seturilor) sunt totaluri alternative valide.
  const approved = new Map<string, Map<number, Set<number>>>();
  const approve = (sku: string, quantity: number, price: number): void => {
    if (!catalog.has(sku)) return;
    const byQuantity = approved.get(sku) ?? new Map<number, Set<number>>();
    const totals = byQuantity.get(quantity) ?? new Set<number>();
    totals.add(price);
    byQuantity.set(quantity, totals);
    approved.set(sku, byQuantity);
  };
  for (const route of knowledge.adRoutes) {
    for (const sku of route.allowedSkus) {
      for (const offer of route.offers) approve(sku, offer.quantity, offer.price);
    }
    for (const bundle of route.bundles ?? []) {
      for (const line of bundle.lines) approve(line.sku, line.quantity, line.price);
    }
  }
  for (const [sku, approvedOfferTotals] of approved) {
    catalog.set(sku, { ...catalog.get(sku)!, approvedOfferTotals });
  }

  return catalog;
}
