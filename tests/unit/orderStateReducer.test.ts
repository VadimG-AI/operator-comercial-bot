import { describe, expect, test } from "vitest";

import type { SalesState } from "../../src/conversation/salesState.js";
import {
  missingOrderFields,
  reduceOrderState,
} from "../../src/conversation/orderStateReducer.js";
import { resolveDeliveryPolicy } from "../../src/orders/deliveryPolicy.js";

const now = new Date("2026-11-08T10:00:00.000Z");

function salesState(overrides: Partial<SalesState> = {}): SalesState {
  return {
    conversationId: "conversation-1",
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
    productSku: "SKU-1",
    productName: "Produs aprobat",
    productSourceId: "product-1",
    productConfidence: 1,
    quantity: null,
    acceptedOfferTotal: null,
    customerName: null,
    phone: null,
    deliveryAddress: null,
    deliveryMethod: null,
    isTransnistria: false,
    confirmedByCustomer: false,
    lastInboundMessageId: null,
    lastDecisionId: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("cumulative order state reducer", () => {
  test("keeps_quantity_when_phone_and_address_arrive_in_a_later_message", () => {
    const afterQuantity = reduceOrderState(salesState(), { quantity: 1 }, {});
    const afterContactDetails = reduceOrderState(
      afterQuantity,
      { phone: "+373 60 123 456", deliveryAddress: "Sucleia, str. Lenin 6" },
      {},
    );

    expect(afterContactDetails).toMatchObject({
      quantity: 1,
      phone: "+373 60 123 456",
      deliveryAddress: "Sucleia, str. Lenin 6",
    });
  });

  test("does_not_erase_known_values_when_patch_fields_are_absent_or_null", () => {
    const previous = salesState({
      quantity: 3,
      customerName: "Ana Popescu",
      phone: "060000000",
      deliveryAddress: "Chișinău, str. Decebal 10",
    });

    const next = reduceOrderState(
      previous,
      { quantity: null, customerName: null },
      {},
    );

    expect(next).toEqual(previous);
  });

  test("replaces_a_known_value_only_when_the_current_message_explicitly_corrects_it", () => {
    const previous = salesState({ quantity: 3 });
    const unverified = reduceOrderState(previous, { quantity: 1 }, {});
    const corrected = reduceOrderState(
      previous,
      { quantity: 1 },
      { explicitCorrections: ["quantity"] },
    );

    expect(unverified.quantity).toBe(3);
    expect(corrected.quantity).toBe(1);
  });

  test("accepts_the_Meta_profile_name_for_courier_without_requesting_another_name", () => {
    const state = salesState({
      quantity: 3,
      phone: "060000000",
      deliveryAddress: "Chișinău, str. Decebal 10",
      deliveryMethod: "courier",
    });
    const policy = resolveDeliveryPolicy(
      [{ role: "customer", text: "Adresa: Chișinău, str. Decebal 10" }],
      { deliveryMethod: "courier", isTransnistria: false, profileName: "Vera Cernegal" },
    );

    expect(missingOrderFields(state, policy)).not.toContain("customerName");
  });

  test("requires_a_customer_full_name_for_postal_delivery", () => {
    const state = salesState({
      quantity: 3,
      phone: "060000000",
      deliveryAddress: "satul Costești, raionul Ialoveni",
    });
    const policy = resolveDeliveryPolicy(
      [{ role: "customer", text: "Vreau livrarea prin poștă." }],
      { deliveryMethod: "postal", isTransnistria: false, profileName: "Vera Cernegal" },
    );

    expect(missingOrderFields(state, policy)).toContain("customerName");
  });

  test("requires_postal_delivery_for_Transnistria", () => {
    const state = salesState({
      quantity: 3,
      phone: "060000000",
      customerName: "Ana Popescu",
      deliveryAddress: "Tiraspol, str. Lenin 10",
      deliveryMethod: "courier",
      isTransnistria: true,
    });
    const policy = resolveDeliveryPolicy(
      [{ role: "customer", text: "Tiraspol, str. Lenin 10. Vreau curier." }],
      { deliveryMethod: "courier", isTransnistria: true },
    );

    expect(missingOrderFields(state, policy)).toContain("deliveryMethod");
  });

  test("uses_explicit_non_Transnistria_state_over_an_old_Transnistria_message", () => {
    const policy = resolveDeliveryPolicy(
      [{ role: "customer", text: "Tiraspol, str. Lenin 10" }],
      { deliveryMethod: "courier", isTransnistria: false },
    );

    expect(policy).toMatchObject({
      deliveryMethod: "courier",
      isTransnistria: false,
      requiresCustomerProvidedFullName: false,
      unsupportedDeliveryMethod: false,
    });
  });

  test("uses_corrected_structured_courier_method_over_an_old_postal_message", () => {
    const policy = resolveDeliveryPolicy(
      [{ role: "customer", text: "Vreau livrarea prin poștă." }],
      { deliveryMethod: "courier", isTransnistria: false },
    );

    expect(policy).toMatchObject({
      deliveryMethod: "courier",
      isTransnistria: false,
      requiresCustomerProvidedFullName: false,
      unsupportedDeliveryMethod: false,
    });
  });
});
