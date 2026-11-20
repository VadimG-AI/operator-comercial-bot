import { describe, expect, test } from "vitest";
import { vi } from "vitest";
import type { Pool } from "pg";

async function moduleUnderTest() {
  const module = await import(
    "../../src/conversation/offerSnapshot.js"
  ).catch(() => undefined);
  expect(module).toBeDefined();
  if (module === undefined) throw new Error("Conversation offer snapshot module missing");
  return module;
}

const adProduct = {
  productName: "Crema istorică",
  skus: ["SKU-HIST"],
  shades: {},
  offers: [{ quantity: 1, price: 260, deliveryIncluded: true }],
  bundles: [{
    total: 460,
    lines: [
      { sku: "SKU-HIST", quantity: 1, price: 230 },
      { sku: "SKU-BONUS", quantity: 1, price: 230 },
    ],
  }],
  sourceId: "ad-route:historic-260-v1",
};

describe("conversation offer snapshot", () => {
  test("normalizes a verified ad route into an exact immutable commercial snapshot", async () => {
    const module = await moduleUnderTest();
    const observedAt = new Date("2026-10-01T10:00:00.000Z");

    const candidate = module.offerSnapshotCandidateFromAdProduct({
      conversationId: "conversation-1",
      adProduct,
      sourceKind: "ad",
      sourceMessageId: "message-referral-1",
      sourceObservedAt: observedAt,
      changeReason: "verified_backfill",
    });

    expect(candidate).toEqual({
      conversationId: "conversation-1",
      productName: "Crema istorică",
      productSkus: ["SKU-HIST"],
      offers: [{
        sku: "SKU-HIST",
        quantity: 1,
        productPrice: 260,
        deliveryPrice: 0,
        totalPrice: 260,
        deliveryIncluded: true,
      }],
      bundles: [{
        totalPrice: 460,
        lines: [
          { sku: "SKU-HIST", quantity: 1, productPrice: 230 },
          { sku: "SKU-BONUS", quantity: 1, productPrice: 230 },
        ],
      }],
      currency: "MDL",
      sourceKind: "ad",
      sourceId: "ad-route:historic-260-v1",
      sourceMessageId: "message-referral-1",
      sourceObservedAt: observedAt,
      changeReason: "verified_backfill",
    });
  });

  test("matches only the exact SKU quantity and accepted total stored in the snapshot", async () => {
    const module = await moduleUnderTest();
    const snapshot = {
      ...module.offerSnapshotCandidateFromAdProduct({
        conversationId: "conversation-1",
        adProduct,
        sourceKind: "ad",
        sourceMessageId: "message-referral-1",
        sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
        changeReason: "verified_backfill",
      }),
      version: 1,
      createdAt: new Date("2026-11-09T10:00:00.000Z"),
    };

    expect(module.snapshotLinesForAcceptedOffer(snapshot, "SKU-HIST", 1, 260)).toEqual([
      { sku: "SKU-HIST", quantity: 1, offerTotal: 260 },
    ]);
    expect(module.snapshotLinesForAcceptedOffer(snapshot, "SKU-HIST", 1, 310)).toBeUndefined();
    expect(module.snapshotLinesForAcceptedOffer(snapshot, "SKU-OTHER", 1, 260)).toBeUndefined();
  });

  test("keeps an existing snapshot during backfill and versions only a verified new offer", async () => {
    const module = await moduleUnderTest();
    const rows: Array<Record<string, unknown>> = [];
    const client = {
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        if (sql.includes("SELECT pg_advisory_xact_lock")) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes("SELECT * FROM conversation_offer_snapshots")) {
          return { rows: rows.length === 0 ? [] : [rows.at(-1)], rowCount: rows.length === 0 ? 0 : 1 };
        }
        if (sql.includes("INSERT INTO conversation_offer_snapshots")) {
          const row = {
            conversation_id: values[0],
            version: values[1],
            product_name: values[2],
            product_skus: JSON.parse(String(values[3])),
            offers: JSON.parse(String(values[4])),
            bundles: JSON.parse(String(values[5])),
            currency: values[6],
            source_kind: values[7],
            source_id: values[8],
            source_message_id: values[9],
            source_observed_at: values[10],
            change_reason: values[11],
            created_at: new Date("2026-11-09T10:00:00.000Z"),
          };
          rows.push(row);
          return { rows: [row], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      }),
      release: vi.fn(),
    };
    const store = module.createConversationOfferSnapshotStore({} as Pool);
    const initial = module.offerSnapshotCandidateFromAdProduct({
      conversationId: "conversation-1",
      adProduct,
      sourceKind: "ad",
      sourceMessageId: "message-referral-1",
      sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
      changeReason: "verified_backfill",
    });

    const initialOffer = initial.offers[0]!;
    const first = await store.captureVerified(initial, client as never);
    const refusedBackfill = await store.captureVerified({
      ...initial,
      offers: [{ ...initialOffer, totalPrice: 310, productPrice: 310 }],
      sourceId: "catalog:current-price",
      changeReason: "verified_backfill",
    }, client as never);
    const refusedReplayOfSameReferral = await store.captureVerified({
      ...initial,
      offers: [{ ...initialOffer, totalPrice: 280, productPrice: 280 }],
      sourceId: "ad-route:new-280-v2",
      changeReason: "verified_new_offer",
    }, client as never);
    const replacement = await store.captureVerified({
      ...initial,
      offers: [{ ...initialOffer, totalPrice: 280, productPrice: 280 }],
      sourceId: "ad-route:new-280-v2",
      sourceMessageId: "message-referral-2",
      sourceObservedAt: new Date("2026-11-09T11:00:00.000Z"),
      changeReason: "verified_new_offer",
    }, client as never);

    expect(first).toMatchObject({ version: 1, changeReason: "initial_verified", sourceId: adProduct.sourceId });
    expect(refusedBackfill).toEqual(first);
    expect(refusedReplayOfSameReferral).toEqual(first);
    expect(replacement).toMatchObject({ version: 2, changeReason: "verified_new_offer", sourceId: "ad-route:new-280-v2" });
    expect(rows).toHaveLength(2);
  });
});
