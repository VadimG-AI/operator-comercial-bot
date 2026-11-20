export interface CatalogItem {
  sku: string;
  name: string;
  offers: ReadonlyMap<number, number>;
  // Totaluri aprobate pe reclame (oferta reclamei sau rândul unui set), pe cantitate.
  approvedOfferTotals?: ReadonlyMap<number, ReadonlySet<number>>;
}

export type Catalog = ReadonlyMap<string, CatalogItem>;

export interface OrderItemDraft {
  sku?: string;
  productName?: string;
  quantity?: number;
  unitPrice?: number;
  offerTotal?: number;
}

export interface OrderDraft {
  externalKey: string;
  source: string;
  customerName?: string;
  phone?: string;
  address?: string;
  page?: string;
  createdAt: Date;
  items: readonly OrderItemDraft[];
}

export interface ValidOrderItem {
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  offerTotal: number;
}

export interface ValidOrder {
  externalKey: string;
  source: string;
  customerName: string;
  phone: string;
  address: string;
  page?: string;
  createdAt: Date;
  operator: "AI";
  totalAmount: number;
  items: readonly ValidOrderItem[];
}

export interface ValidationIssue {
  code: string;
  message: string;
  itemIndex?: number;
}
