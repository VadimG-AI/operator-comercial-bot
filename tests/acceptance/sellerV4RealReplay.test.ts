import { beforeAll, describe, expect, it } from "vitest";

import { runSellerV4Replay, type SellerV4ReplaySummary } from "../../src/evaluation/replaySellerV4.js";

let replay: SellerV4ReplaySummary;

beforeAll(async () => {
  replay = await runSellerV4Replay();
});

function replayCase(id: string) {
  const result = replay.cases.find((candidate) => candidate.id === id);
  if (result === undefined) throw new Error(`Missing replay case: ${id}`);
  return result;
}

describe("AI Seller v4 offline replay acceptance", () => {
  it("keeps the nine anonymous cases and suppresses reaction replies", () => {
    expect(replay.cases).toHaveLength(9);
    const result = replayCase("case-01-reaction");
    expect(result.observed).toMatchObject({
      modelCalls: 0,
      action: "none",
      replyText: "",
      handoff: false,
    });
  });

  it("hands adverse reactions to an operator without commercial advice", () => {
    expect(replayCase("case-02-adverse").observed).toMatchObject({
      action: "handoff",
      replyText: "",
      commercialAdvice: false,
    });
  });

  it("keeps the violet paste context and a relevant reply", () => {
    expect(replayCase("case-03-product").observed).toMatchObject({
      productName: "Pastă violetă",
      replyMentionsProduct: true,
      mentionsVacuum: false,
    });
  });

  it("asks once without referral and offers directly with persistent context", () => {
    expect(replayCase("case-04-clarification").observed).toMatchObject({
      withoutReferralClarifications: 1,
      persistentContextDirectOffer: true,
      persistentContextClarifications: 0,
    });
  });

  it("accumulates the order and creates one simulated draft without redundant confirmation", () => {
    expect(replayCase("case-05-order").observed).toMatchObject({
      quantity: 1,
      deliveryAddress: "Localitate fictivă, Strada Test 5",
      phone: "+37300000005",
      confirmationQuestions: 0,
      asksOnlyConfirmation: false,
      simulatedDrafts: 1,
      idempotentDrafts: 1,
      confirmationActions: 1,
      confirmedByCustomer: true,
    });
  });

  it("expires Meta's lease but keeps dashboard ownership and known fields", () => {
    expect(replayCase("case-06-ownership").observed).toMatchObject({
      expiredMetaOwner: "ai",
      preservedQuantity: 1,
      preservedPhone: "+37300000006",
      dashboardOwner: "human",
      dashboardOwnerUntil: null,
    });
  });

  it("creates only a private draft for the commercial comment", () => {
    expect(replayCase("case-07-comment").observed).toMatchObject({
      result: "private_draft",
      publicReplies: 0,
    });
  });

  it("keeps the historical SD51209 offer of 260 lei when the current catalog says 218", () => {
    expect(replayCase("case-08-historical-offer-snapshot").observed).toMatchObject({
      productSku: "SD51209",
      snapshotTotal: 260,
      currentCatalogTotal: 218,
      orderTotal: 260,
      confirmationActions: 1,
      simulatedDrafts: 1,
      captureCount: 0,
    });
  });

  it("captures a new verified ad offer once and reuses it through confirmation", () => {
    expect(replayCase("case-09-new-offer-snapshot").observed).toMatchObject({
      productSku: "SD51209",
      snapshotTotal: 260,
      orderTotal: 260,
      confirmationActions: 1,
      simulatedDrafts: 1,
      captureCount: 1,
    });
  });

  it("keeps each inbound to at most one model call with no external effects", () => {
    expect(replay.cases.every((candidate) => candidate.status === "passed")).toBe(true);
    expect(replay.maxModelCallsPerInbound).toBeLessThanOrEqual(1);
    expect(replay.totals).toMatchObject({ externalSends: 0, realOrders: 0, publicReplies: 0 });
  });
});
