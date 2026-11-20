import { describe, expect, test } from "vitest";

import type { CatalogLine } from "../../src/ai/sellerV3.js";
import { validateSellerV4Reply } from "../../src/ai/validateSellerV4Reply.js";

const catalog: CatalogLine[] = [{
  sku: "ME1010",
  title: "Cremă călcâie",
  offers: [
    { quantity: 1, price: 199, deliveryIncluded: false },
    { quantity: 2, price: 358, deliveryIncluded: true },
  ],
  sourceId: "catalog-me1010",
}];

const base = { language: "RO" as const, sku: "ME1010", catalog };

describe("validateSellerV4Reply", () => {
  test("accepts_catalog_prices_and_the_single_unit_delivery_total", () => {
    expect(validateSellerV4Reply({ ...base, replyText: "1 bucată 199 lei + 40 lei livrare = 239 lei; 2 bucăți 358 lei." })).toEqual([]);
  });

  test("rejects_an_invented_price", () => {
    expect(validateSellerV4Reply({ ...base, replyText: "Azi doar 150 lei." }))
      .toContainEqual({ code: "unsupported_price", detail: "150" });
  });

  test("rejects_forbidden_words_medical_claims_and_internal_sku", () => {
    const codes = validateSellerV4Reply({ ...base, replyText: "Produs din China, vindecă fisurile, cod ME1010." })
      .map((issue) => issue.code);
    expect(codes).toEqual(expect.arrayContaining(["playbook_forbidden_word", "medical_claim", "internal_sku_exposed"]));
  });

  test("allows_skin_look_links_and_rejects_foreign_links", () => {
    expect(validateSellerV4Reply({ ...base, replyText: "Detalii: https://crema-calcaie.skin-look.com/" })).toEqual([]);
    expect(validateSellerV4Reply({ ...base, replyText: "Plătește aici: https://evil.example/pay" }))
      .toContainEqual({ code: "unapproved_link", detail: "replyText" });
  });

  test("rejects_a_reply_in_the_wrong_language", () => {
    expect(validateSellerV4Reply({ ...base, language: "RU", replyText: "Bună ziua, avem în stoc." }))
      .toContainEqual({ code: "language_mismatch", detail: "expected_RU" });
    expect(validateSellerV4Reply({ ...base, language: "RU", replyText: "Здравствуйте, крем ME 199 лей." })).toEqual([]);
  });
});
