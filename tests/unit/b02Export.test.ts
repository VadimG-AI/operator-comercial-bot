import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  exportB02,
  validateB02Bundle,
  type B02FixtureBundle,
} from "../../scripts/export-b02.js";

const workbookPath = resolve(
  process.cwd(),
  "..",
  "..",
  "outputs",
  "01a0f0fc-3d1d-7572-9488-ad90fcd703a9",
  "B02_product_price_offer_master_v1.xlsx",
);

describe("B02 fixture export", () => {
  test("exports exactly 30 grounded RO/RU dialogue cases", async () => {
    const bundle = await exportB02(workbookPath);

    expect(bundle.dialogues).toHaveLength(30);
    expect(new Set(bundle.dialogues.map((item) => item.id)).size).toBe(30);
    expect(new Set(bundle.dialogues.map((item) => item.language))).toEqual(
      new Set(["RO", "RU"]),
    );

    const skuSet = new Set(bundle.products.map((product) => product.sku));
    for (const dialogue of bundle.dialogues) {
      expect(dialogue.expectedReply.trim().length).toBeGreaterThan(0);
      expect(["RO", "RU"]).toContain(dialogue.language);
      for (const sku of dialogue.skuRefs) expect(skuSet.has(sku)).toBe(true);
    }
  });

  test("active offer keys are unique and all prices are positive numbers", async () => {
    const bundle = await exportB02(workbookPath);
    const active = bundle.offers.productOffers.filter(
      (offer) => offer.status === "active",
    );
    const keys = active.map((offer) => `${offer.sku}:${offer.quantity}`);

    expect(new Set(keys).size).toBe(keys.length);
    for (const offer of active) {
      expect(Number.isFinite(offer.price)).toBe(true);
      expect(offer.price).toBeGreaterThan(0);
    }
    expect(validateB02Bundle(bundle)).toEqual([]);
  });

  test("duplicate active SKU plus quantity fails bundle validation", async () => {
    const bundle = await exportB02(workbookPath);
    const first = bundle.offers.productOffers.find(
      (offer) => offer.status === "active",
    );
    expect(first).toBeDefined();
    const duplicate: B02FixtureBundle = {
      ...bundle,
      offers: {
        ...bundle.offers,
        productOffers: [...bundle.offers.productOffers, { ...first! }],
      },
    };

    expect(validateB02Bundle(duplicate)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "duplicate_active_offer" }),
      ]),
    );
  });
});
