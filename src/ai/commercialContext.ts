import type { SellerContext } from "./contextBuilder.js";

export function hasVerifiedCommercialContext(context: SellerContext): boolean {
  const offers = [
    ...(context.selectedOffer === undefined ? [] : [context.selectedOffer]),
    ...(context.availableOffers ?? []),
  ];

  return offers.some((offer) =>
    offer.sourceId.trim().length > 0 &&
    context.sourceIds.includes(offer.sourceId) &&
    context.allowedSkus.includes(offer.sku) &&
    Number.isInteger(offer.quantity) &&
    offer.quantity > 0 &&
    Number.isFinite(offer.price) &&
    offer.price >= 0
  );
}

export function asksGenericProductClarification(replyText: string): boolean {
  return /(?:^|[\s,;.!?])(?:ce\s+produs|pentru\s+ce\s+produs|la\s+ce\s+produs|care\s+produs|despre\s+ce\s+produs|как(?:ой(?:\s+именно)?\s+)(?:товар|продукт)|о\s+каком\s+(?:товаре|продукте))(?=$|[^\p{L}\p{N}])[^?.!]*(?:[?.!]|$)/iu.test(
    replyText,
  );
}
