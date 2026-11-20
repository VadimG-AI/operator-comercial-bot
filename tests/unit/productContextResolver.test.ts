import type { Pool } from "pg";
import { describe, expect, test, vi } from "vitest";

import type { CatalogLine } from "../../src/ai/sellerV3.js";
import { resolveProductContext } from "../../src/ai/productContextResolver.js";
import type { ProductPageContext } from "../../src/ai/productPage.js";
import type { SalesState } from "../../src/conversation/salesState.js";
import { createSalesStateStore } from "../../src/conversation/salesState.js";

const now = new Date("2026-11-08T10:00:00.000Z");

function product(
  sku: string,
  title: string,
  sourceId = `source-${sku}`,
): CatalogLine {
  return {
    sku,
    title,
    offers: [{ quantity: 1, price: 100, deliveryIncluded: false }],
    sourceId,
    description: `Informații verificate pentru ${title}.`,
  };
}

const catalog = [
  product("CREAM-1", "Crema Avocado"),
  product("TOOTH-1", "Pasta de dinți Violet"),
  product("TOOTH-2", "Pasta de dinți Mint"),
  product("TOOTH-3", "Pasta de dinți Herbal"),
  product("TOOTH-4", "Pasta de dinți White"),
  product("TOOTH-5", "Pasta de dinți Fresh"),
  product("TOOTH-6", "Pasta de dinți Sensitive"),
];

function salesState(overrides: Partial<SalesState> = {}): SalesState {
  return {
    conversationId: "conversation-1",
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
    productSku: "CREAM-1",
    productName: "Crema Avocado",
    productSourceId: "source-CREAM-1",
    productConfidence: 1,
    quantity: null,
    acceptedOfferTotal: null,
    customerName: null,
    phone: null,
    deliveryAddress: null,
    deliveryMethod: null,
    isTransnistria: false,
    confirmedByCustomer: false,
    lastInboundMessageId: "inbound-1",
    lastDecisionId: null,
    version: 4,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function testPool(initial?: { version: number; productSku: string; productName: string; productSourceId: string; productConfidence: number }) {
  let row = initial === undefined ? undefined : { ...initial };
  const query = vi.fn(async (_sql: string, values: unknown[] = []) => {
    const [conversationId, productSku, productName, sourceId, confidence, expectedVersion] = values;
    if (expectedVersion === null && row === undefined) {
      row = {
        version: 1,
        productSku: String(productSku),
        productName: String(productName),
        productSourceId: String(sourceId),
        productConfidence: Number(confidence),
      };
      return { rows: [{ version: 1 }], rowCount: 1 };
    }
    if (typeof expectedVersion === "number" && row?.version === expectedVersion) {
      Object.assign(row, {
        productSku,
        productName,
        productSourceId: sourceId,
        productConfidence: confidence,
        version: row.version + 1,
      });
      return { rows: [{ version: row.version }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  return {
    pool: { query } as unknown as Pool,
    query,
    get row() {
      return row;
    },
  };
}

describe("persistent product context resolver", () => {
  test("persists_a_current_verified_referral_product", async () => {
    const resolved = resolveProductContext({
      message: "Preț?",
      catalog,
      adProduct: {
        productName: "Crema Avocado",
        skus: ["CREAM-1"],
        shades: {},
        offers: [{ quantity: 1, price: 100, deliveryIncluded: false }],
        sourceId: "ad-route-cream",
      },
    });
    const database = testPool();
    const store = createSalesStateStore(database.pool);

    const saved = await store.saveProductContext("conversation-1", resolved, null);

    expect(resolved.primary).toMatchObject({ sku: "CREAM-1", title: "Crema Avocado" });
    expect(resolved.sourceId).toBe("ad-route-cream");
    expect(saved).toBe(true);
    expect(database.row).toEqual({
      version: 1,
      productSku: "CREAM-1",
      productName: "Crema Avocado",
      productSourceId: "ad-route-cream",
      productConfidence: 1,
    });
  });

  test("reuses_persisted_product_for_a_generic_price_message_without_referral", () => {
    const resolved = resolveProductContext({
      message: "Preț?",
      catalog,
      salesState: salesState(),
    });

    expect(resolved.primary).toMatchObject({ sku: "CREAM-1", title: "Crema Avocado" });
    expect(resolved.sourceId).toBe("source-CREAM-1");
  });

  test("uses_a_current_verified_landing_when_it_matches_one_catalog_product", () => {
    const landing: ProductPageContext = {
      url: "https://skinlook.test/pasta-violet",
      title: "Pasta de dinți Violet",
      text: "Pasta de dinți Violet. Oferta verificată.",
      prices: [100],
      sourceId: "landing:skinlook.test/pasta-violet",
    };
    const resolved = resolveProductContext({
      message: "Preț?",
      catalog,
      salesState: salesState(),
      adPage: landing,
    });

    expect(resolved.primary).toMatchObject({ sku: "TOOTH-1", title: "Pasta de dinți Violet" });
    expect(resolved.sourceId).toBe("landing:skinlook.test/pasta-violet");
  });

  test("prefers_a_current_verified_referral_over_an_older_persisted_product", () => {
    const resolved = resolveProductContext({
      message: "Preț?",
      catalog,
      salesState: salesState(),
      adProduct: {
        productName: "Pasta de dinți Violet",
        skus: ["TOOTH-1"],
        shades: {},
        offers: [{ quantity: 1, price: 100, deliveryIncluded: false }],
        sourceId: "ad-route-toothpaste",
      },
    });

    expect(resolved.primary).toMatchObject({ sku: "TOOTH-1", title: "Pasta de dinți Violet" });
    expect(resolved.sourceId).toBe("ad-route-toothpaste");
  });

  test("replaces_old_product_context_when_the_customer_explicitly_requests_another_catalog_product", () => {
    const resolved = resolveProductContext({
      message: "Vreau pasta de dinți Violet",
      catalog,
      salesState: salesState(),
      adProduct: {
        productName: "Crema Avocado",
        skus: ["CREAM-1"],
        shades: {},
        offers: [{ quantity: 1, price: 100, deliveryIncluded: false }],
        sourceId: "old-ad-route-cream",
      },
    });

    expect(resolved.primary).toMatchObject({ sku: "TOOTH-1", title: "Pasta de dinți Violet" });
    expect(resolved.sourceId).toBe("source-TOOTH-1");
  });

  test("does_not_reuse_the_old_product_when_the_new_product_request_is_still_ambiguous", () => {
    const resolved = resolveProductContext({
      message: "pasta de dinți",
      catalog,
      salesState: salesState(),
    });

    expect(resolved.primary).toBeNull();
    expect(resolved.candidates.every((candidate) => candidate.sku !== "CREAM-1")).toBe(true);
  });

  test("returns_ambiguous_when_no_context_or_catalog_match_exists", () => {
    const resolved = resolveProductContext({ message: "Preț?", catalog });

    expect(resolved).toEqual({
      primary: null,
      candidates: [],
      sourceId: null,
      confidence: 0,
    });
  });

  test("limits_resolved_product_candidates_to_five", () => {
    const resolved = resolveProductContext({
      message: "pasta de dinți",
      catalog,
    });

    expect(resolved.candidates).toHaveLength(5);
    expect(resolved.candidates.length).toBeLessThanOrEqual(5);
  });

  test("does_not_clear_context_for_ambiguity_or_overwrite_a_newer_context", async () => {
    const ambiguous = resolveProductContext({ message: "Preț?", catalog });
    const database = testPool({
      version: 9,
      productSku: "TOOTH-1",
      productName: "Pasta de dinți Violet",
      productSourceId: "source-TOOTH-1",
      productConfidence: 1,
    });
    const store = createSalesStateStore(database.pool);

    const ambiguousSave = await store.saveProductContext("conversation-1", ambiguous, 9);
    const staleSave = await store.saveProductContext(
      "conversation-1",
      {
        primary: {
          sku: "CREAM-1",
          title: "Crema Avocado",
          summary: "Informații verificate pentru Crema Avocado.",
          sourceId: "source-CREAM-1",
        },
        candidates: [],
        sourceId: "source-CREAM-1",
        confidence: 1,
      },
      8,
    );

    expect(ambiguousSave).toBe(false);
    expect(staleSave).toBe(false);
    expect(database.query).toHaveBeenCalledTimes(1);
    expect(database.query.mock.calls[0]?.[0]).toContain("version = $6");
    expect(database.query.mock.calls[0]?.[1]?.[5]).toBe(8);
    expect(database.row).toMatchObject({
      version: 9,
      productSku: "TOOTH-1",
      productName: "Pasta de dinți Violet",
      productSourceId: "source-TOOTH-1",
    });
  });
});
