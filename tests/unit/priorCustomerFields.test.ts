import { describe, expect, test, vi } from "vitest";

import {
  hasRepeatPurchaseIntent,
  loadUniquePriorCustomerFields,
} from "../../src/orders/priorCustomerFields.js";

describe("prior customer details", () => {
  test("detects an explicit repeat purchase but not an ordinary product question", () => {
    expect(hasRepeatPurchaseIntent([
      { role: "customer", text: "Am mai luat de 2 ori de la dvs. Vreau să mai comand." },
    ])).toBe(true);
    expect(hasRepeatPurchaseIntent([
      { role: "customer", text: "Cât costă crema?" },
    ])).toBe(false);
  });

  test("returns CRM details only when phone and address are each unique", async () => {
    const query = vi.fn(async () => ({
      rows: [{
        phone: "060000000",
        delivery_address: "Chișinău, str. Test 1",
        phone_variants: "1",
        address_variants: "1",
      }],
    }));

    await expect(loadUniquePriorCustomerFields(
      { query } as never,
      "Ana Popescu",
      "conversation-1",
    )).resolves.toEqual({
      customerName: "Ana Popescu",
      phone: "060000000",
      deliveryAddress: "Chișinău, str. Test 1",
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("count(DISTINCT"), [
      "Ana Popescu",
      "conversation-1",
    ]);
  });

  test("refuses conflicting historical customer details", async () => {
    const query = vi.fn(async () => ({
      rows: [{
        phone: "060000000",
        delivery_address: "Chișinău, str. Test 1",
        phone_variants: "2",
        address_variants: "1",
      }],
    }));

    await expect(loadUniquePriorCustomerFields(
      { query } as never,
      "Ana Popescu",
      "conversation-1",
    )).resolves.toBeUndefined();
  });
});
