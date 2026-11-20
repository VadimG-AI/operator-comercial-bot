export interface SellerProduct {
  sku: string;
  name: string;
  description: string;
  active: boolean;
}

export interface SellerOffer {
  sourceId: string;
  sku: string;
  quantity: number;
  price: number;
}

export interface PriceListOffer extends SellerOffer {
  deliveryIncluded: boolean;
}

export interface SellerCatalog {
  productsBySku: ReadonlyMap<string, SellerProduct>;
  offersBySku: ReadonlyMap<string, readonly SellerOffer[]>;
}

export function createSellerCatalog(
  products: readonly SellerProduct[],
  offers: readonly SellerOffer[],
): SellerCatalog {
  const productsBySku = new Map<string, SellerProduct>();
  for (const product of products) {
    if (productsBySku.has(product.sku)) throw new Error(`duplicate_sku:${product.sku}`);
    productsBySku.set(product.sku, product);
  }
  const offersBySku = new Map<string, SellerOffer[]>();
  const offerKeys = new Set<string>();
  for (const offer of offers) {
    const key = `${offer.sku}:${offer.quantity}:${offer.sourceId}`;
    if (offerKeys.has(key)) throw new Error(`duplicate_offer:${key}`);
    offerKeys.add(key);
    const current = offersBySku.get(offer.sku) ?? [];
    current.push(offer);
    offersBySku.set(offer.sku, current);
  }
  return { productsBySku, offersBySku };
}
