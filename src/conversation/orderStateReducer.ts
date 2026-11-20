import type { SalesState } from "./salesState.js";
import type { DeliveryPolicy } from "../orders/deliveryPolicy.js";

export type OrderStateField =
  | "quantity"
  | "acceptedOfferTotal"
  | "customerName"
  | "phone"
  | "deliveryAddress"
  | "deliveryMethod"
  | "isTransnistria"
  | "confirmedByCustomer";

export type OrderStatePatch = {
  [Field in OrderStateField]?: SalesState[Field] | null;
};

export type OrderStateEvidence = {
  explicitCorrections?: readonly OrderStateField[];
};

export type OrderStateSnapshot = Pick<SalesState, OrderStateField>;

const ORDER_STATE_FIELDS: readonly OrderStateField[] = [
  "quantity",
  "acceptedOfferTotal",
  "customerName",
  "phone",
  "deliveryAddress",
  "deliveryMethod",
  "isTransnistria",
  "confirmedByCustomer",
];

export function reduceOrderState(
  previous: SalesState,
  patch: OrderStatePatch,
  evidence: OrderStateEvidence = {},
): SalesState {
  const explicitCorrections = new Set(evidence.explicitCorrections ?? []);
  const next = { ...previous };

  for (const field of ORDER_STATE_FIELDS) {
    const incoming = patch[field];
    if (incoming === undefined || incoming === null) continue;

    const current = previous[field];
    const isExplicitCorrection = explicitCorrections.has(field);
    if (current === null || current === incoming || isExplicitCorrection) {
      Object.assign(next, { [field]: incoming });
    }
  }

  return next;
}

export function missingOrderFields(
  state: OrderStateSnapshot,
  policy: DeliveryPolicy,
): OrderStateField[] {
  const missing: OrderStateField[] = [];
  if (state.quantity === null || !Number.isInteger(state.quantity) || state.quantity <= 0) {
    missing.push("quantity");
  }
  if (state.acceptedOfferTotal === null || state.acceptedOfferTotal <= 0) {
    missing.push("acceptedOfferTotal");
  }
  if (state.phone?.trim().length === 0 || state.phone === null) missing.push("phone");
  if (state.deliveryAddress?.trim().length === 0 || state.deliveryAddress === null) {
    missing.push("deliveryAddress");
  }

  const customerName = state.customerName?.trim() ?? "";
  const profileName = policy.profileName?.trim() ?? "";
  if (policy.requiresCustomerProvidedFullName) {
    if (!hasFullName(customerName)) missing.push("customerName");
  } else if (customerName.length === 0 && profileName.length === 0) {
    missing.push("customerName");
  }

  if (policy.unsupportedDeliveryMethod) missing.push("deliveryMethod");
  return missing;
}

function hasFullName(value: string): boolean {
  return value.split(/\s+/u).filter((part) => /\p{L}/u.test(part)).length >= 2;
}
