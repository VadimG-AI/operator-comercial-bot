import type {
  Catalog,
  OrderDraft,
  ValidOrder,
  ValidOrderItem,
  ValidationIssue,
} from "./types.js";

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0;
}

export function validateOrderDraft(
  input: OrderDraft,
  catalog: Catalog,
): ValidOrder | ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (isBlank(input.customerName)) {
    issues.push({ code: "missing_customer_name", message: "Lipsește numele clientului." });
  }
  if (isBlank(input.phone)) {
    issues.push({ code: "missing_phone", message: "Lipsește telefonul clientului." });
  }
  if (isBlank(input.address)) {
    issues.push({ code: "missing_address", message: "Lipsește adresa de livrare." });
  }
  if (input.items.length === 0) {
    issues.push({ code: "missing_product", message: "Comanda nu conține produse." });
  }

  const validItems: ValidOrderItem[] = [];
  input.items.forEach((item, itemIndex) => {
    if (item.quantity === undefined || !Number.isInteger(item.quantity) || item.quantity <= 0) {
      issues.push({ code: "missing_quantity", message: "Lipsește cantitatea validă.", itemIndex });
    }
    if (item.unitPrice === undefined || !Number.isFinite(item.unitPrice) || item.unitPrice < 0) {
      issues.push({ code: "missing_price", message: "Lipsește prețul valid.", itemIndex });
    }

    const sku = item.sku?.trim();
    const catalogItem = sku === undefined ? undefined : catalog.get(sku);
    if (catalogItem === undefined) {
      issues.push({ code: "unknown_sku", message: "Produsul nu există în catalog.", itemIndex });
      return;
    }

    const validQuantity =
      item.quantity !== undefined && Number.isInteger(item.quantity) && item.quantity > 0;
    const masterTotal = validQuantity ? catalogItem.offers.get(item.quantity!) : undefined;
    const approvedOnAd =
      validQuantity &&
      item.offerTotal !== undefined &&
      (catalogItem.approvedOfferTotals?.get(item.quantity!)?.has(item.offerTotal) ?? false);
    const offerTotal = approvedOnAd ? item.offerTotal : masterTotal;
    if (offerTotal === undefined) {
      if (item.quantity !== undefined && Number.isInteger(item.quantity) && item.quantity > 0) {
        issues.push({ code: "unknown_offer", message: "Nu există ofertă activă pentru cantitatea aleasă.", itemIndex });
      }
      return;
    }

    const catalogUnitPrice = Math.round((offerTotal / item.quantity!) * 100) / 100;
    if (item.offerTotal !== undefined && Math.abs(item.offerTotal - offerTotal) > 0.001) {
      issues.push({ code: "offer_mismatch", message: "Totalul ofertei nu corespunde catalogului.", itemIndex });
      return;
    }
    if (item.unitPrice !== undefined && Math.abs(item.unitPrice - catalogUnitPrice) > 0.001) {
      issues.push({ code: "price_mismatch", message: "Prețul nu corespunde catalogului.", itemIndex });
      return;
    }
    if (
      item.quantity !== undefined &&
      Number.isInteger(item.quantity) &&
      item.quantity > 0 &&
      item.unitPrice !== undefined &&
      Number.isFinite(item.unitPrice) &&
      item.unitPrice >= 0
    ) {
      validItems.push({
        sku: catalogItem.sku,
        productName: item.productName?.trim() || catalogItem.name,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        offerTotal,
      });
    }
  });

  if (issues.length > 0) {
    return issues;
  }

  const result: ValidOrder = {
    externalKey: input.externalKey,
    source: input.source,
    customerName: input.customerName!.trim(),
    phone: input.phone!.trim(),
    address: input.address!.trim(),
    createdAt: input.createdAt,
    operator: "AI",
    totalAmount: validItems.reduce((sum, item) => sum + item.offerTotal, 0),
    items: validItems,
  };
  if (input.page !== undefined) {
    result.page = input.page;
  }
  return result;
}
