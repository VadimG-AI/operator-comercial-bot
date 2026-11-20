import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  buildEvaluationCases,
  type B02DialogueFixture,
  type CatalogFixture,
  type PolicyFixture,
} from "../../src/evaluation/fixtureCases.js";
import type { DialogueCase } from "../../src/evaluation/runDialogue.js";

async function json<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(path), "utf8")) as T;
}

describe("evaluation knowledge", () => {
  test("attaches relevant approved B02 knowledge and offers to dialogue cases", async () => {
    const b02 = await json<{ dialogues: B02DialogueFixture[] }>(
      "fixtures/dialogues/b02-30.json",
    );
    const extended = await json<{ dialogues: DialogueCase[] }>(
      "fixtures/dialogues/extended-20.json",
    );
    const catalog = await json<CatalogFixture>("fixtures/catalog/offers.json");
    const policies = await json<PolicyFixture>("fixtures/catalog/policies.json");

    const cases = buildEvaluationCases(
      b02.dialogues,
      extended.dialogues,
      catalog,
      policies,
    );
    const polisher = cases.find((item) => item.id === "DT-02")!;
    const upsell = cases.find((item) => item.id === "EXT-11")!;
    const price = cases.find((item) => item.id === "DT-07")!;

    expect(polisher.allowedSkus).toContain("111157");
    expect(polisher.rules?.map((item) => item.sourceId)).toContain(
      "approved:P01-03",
    );
    expect(upsell.rules?.map((item) => item.sourceId)).toContain(
      "approved:P01-03",
    );
    expect(price.catalogOffers).toContainEqual(
      expect.objectContaining({ sku: "ME1010", quantity: 1, price: expect.any(Number) }),
    );
    expect(price.expectedHandoff).toBeUndefined();
  });
});
