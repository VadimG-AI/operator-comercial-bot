import type { OrderStateField, OrderStatePatch } from "./orderStateReducer.js";
import type { SalesState } from "./salesState.js";

// Modelul decide că clienta și-a corectat datele; codul doar verifică că valoarea nouă
// apare chiar în ultimul ei mesaj. Fără această dovadă, câmpul deja completat rămâne neschimbat
// (audit G-4, 10.11.2026). Totalul acceptat urmează cantitatea corectată.

function normalize(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/gu, "")
    .toLowerCase();
}

function digits(value: string): string {
  return value.replace(/\D/gu, "");
}

function wordsGrounded(value: string, message: string): boolean {
  const words = normalize(value).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 3);
  if (words.length === 0) return false;
  const haystack = normalize(message);
  return words.every((word) => haystack.includes(word));
}

export function groundedCustomerCorrections(
  state: Pick<SalesState, OrderStateField>,
  patch: OrderStatePatch,
  latestCustomerText: string,
): OrderStateField[] {
  const text = latestCustomerText;
  if (text.trim().length === 0) return [];
  const corrections: OrderStateField[] = [];
  const changed = (field: OrderStateField) =>
    patch[field] !== undefined && patch[field] !== null && state[field] !== null && state[field] !== patch[field];

  if (changed("quantity")) {
    const quantity = String(patch.quantity);
    if (new RegExp(`(^|\\D)${quantity}(\\D|$)`, "u").test(text)) {
      corrections.push("quantity");
      if (changed("acceptedOfferTotal")) corrections.push("acceptedOfferTotal");
    }
  }
  if (changed("phone")) {
    const phone = digits(String(patch.phone));
    const tail = phone.slice(-8);
    if (tail.length >= 8 && digits(text).includes(tail)) corrections.push("phone");
  }
  if (changed("deliveryAddress") && wordsGrounded(String(patch.deliveryAddress), text)) {
    corrections.push("deliveryAddress");
  }
  if (changed("customerName") && wordsGrounded(String(patch.customerName), text)) {
    corrections.push("customerName");
  }
  return corrections;
}
