import { describe, expect, test } from "vitest";

import { groundedCustomerCorrections } from "../../src/conversation/customerCorrections.js";

const state = {
  quantity: 1,
  acceptedOfferTotal: 239,
  customerName: "Maria Popescu",
  phone: "+37369111222",
  deliveryAddress: "Bălți, str. Ștefan cel Mare 10",
  deliveryMethod: "courier" as const,
  isTransnistria: false,
  confirmedByCustomer: false,
};

describe("grounded customer corrections (audit G-4, 2026-11-10)", () => {
  test("applies a quantity change that the customer wrote, together with the new total", () => {
    expect(groundedCustomerCorrections(state, { quantity: 2, acceptedOfferTotal: 358 }, "Nu, vreau 2 bucăți"))
      .toEqual(["quantity", "acceptedOfferTotal"]);
  });

  test("applies a new phone and address present in the latest message", () => {
    expect(groundedCustomerCorrections(
      state,
      { phone: "+37369333444", deliveryAddress: "Chișinău, str. Ismail 5" },
      "Am greșit: telefonul e 069 333 444, adresa Chisinau str Ismail 5",
    )).toEqual(["phone", "deliveryAddress"]);
  });

  test("ignores a change the customer did not write", () => {
    expect(groundedCustomerCorrections(state, { quantity: 3, phone: "+37369999888" }, "Mulțumesc!"))
      .toEqual([]);
  });

  test("a first value is not a correction and needs no evidence", () => {
    expect(groundedCustomerCorrections({ ...state, quantity: null }, { quantity: 2 }, "ok")).toEqual([]);
  });
});
