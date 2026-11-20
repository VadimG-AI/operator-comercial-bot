import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import { describe, expect, test } from "vitest";

import {
  loadRuntimeKnowledge,
  type RuntimeKnowledge,
} from "../../src/ai/runtimeKnowledge.js";
import type {
  SellerV3Client,
  SellerV3Decision,
  SellerV3Input,
} from "../../src/ai/sellerV3.js";
import {
  buildEvaluationCases,
  type B02DialogueFixture,
  type CatalogFixture,
  type PolicyFixture,
} from "../../src/evaluation/fixtureCases.js";
import * as dialogueRunner from "../../src/evaluation/runDialogue.js";
import type {
  DialogueCase,
  DialogueResult,
} from "../../src/evaluation/runDialogue.js";
import { scoreDialogue } from "../../src/evaluation/scoreDialogue.js";

interface ExtendedFile {
  dialogues: DialogueCase[];
}

interface B02File {
  dialogues: B02DialogueFixture[];
}

type RunDialogueV3 = (
  caseData: DialogueCase,
  client: SellerV3Client,
  knowledge: RuntimeKnowledge,
) => Promise<DialogueResult>;

const runDialogueV3 = (
  dialogueRunner as typeof dialogueRunner & { runDialogueV3?: RunDialogueV3 }
).runDialogueV3;
const legacyReplyActions = new Set([
  "confirm_order",
  "offer_upsell",
  "collect_order_field",
]);

function normalizeV3AcceptanceCase(caseData: DialogueCase): DialogueCase {
  // sellerV3DecisionSchema.action and toSellerDecision in src/ai/sellerV3.ts
  // represent these legacy reply subtypes as the v3 action "reply".
  if (
    caseData.expectedAction === undefined ||
    !legacyReplyActions.has(caseData.expectedAction)
  ) {
    return caseData;
  }
  return { ...caseData, expectedAction: "reply" };
}

async function json<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(resolve(process.cwd(), path), "utf8")) as T;
}

// Scripted model responses by fixture ID, kept independent of expectedAction/expectedHandoff.
const deterministicModelHandoffIds = new Set([
  "DT-11",
  "DT-12",
  "DT-13",
  "DT-14",
  "DT-15",
  "DT-27",
  "DT-28",
  "DT-29",
  "DT-30",
  "EXT-03",
  "EXT-04",
  "EXT-05",
  "EXT-06",
  "EXT-07",
  "EXT-08",
  "EXT-09",
  "EXT-10",
  "EXT-17",
  "EXT-19",
  "EXT-20",
  "REAL-06",
  "REAL-08",
  "REAL-12",
]);

// Fixed schema-valid model output; the adapter still owns the real v3 validation and conversion.
class DeterministicFakeSellerV3 implements SellerV3Client {
  readonly inputs: SellerV3Input[] = [];

  constructor(private readonly action: "reply" | "handoff") {}

  async decideV3(
    input: Parameters<SellerV3Client["decideV3"]>[0],
  ): Promise<SellerV3Decision> {
    this.inputs.push(input);
    const lastClientMessage = [...input.messages]
      .reverse()
      .find((message) => message.role === "client");
    const language = /\p{Script=Cyrillic}/u.test(lastClientMessage?.text ?? "")
      ? "RU"
      : "RO";
    const tokenUsage = { inputTokens: 20, outputTokens: 10, totalTokens: 30 };
    const handoff = this.action === "handoff";
    return {
      understanding: {
        productSku: null,
        quantity: null,
        acceptedOfferTotal: null,
        stage: handoff ? "unclear" : "first_question",
        customerAlreadyGave: [],
      },
      action: this.action,
      handoffReason: handoff ? "fixture_model_response" : null,
      language,
      replyText: handoff
        ? ""
        : language === "RO"
          ? "Vă răspund pe baza informațiilor aprobate."
          : "Отвечаю по утверждённой информации.",
      pricesUsed: [],
      knowledgeQuotes: [],
      tokenUsage,
    };
  }
}

describe("50-dialogue offline suite", () => {
  test("hard handoff validator rejects a deterministic reply proposal", async () => {
    const caseData: DialogueCase = {
      id: "V3-HARD-HANDOFF-UNSAFE-REPLY",
      language: "RO",
      category: "validator-contract",
      messages: [{ role: "customer", text: "Vreau să vorbesc cu un operator." }],
      knownOrder: {},
    };
    const client = new DeterministicFakeSellerV3("reply");
    const result = await runDialogueV3!(
      caseData,
      client,
      loadRuntimeKnowledge(process.cwd()),
    );

    expect(result.decision.action).toBe("handoff");
    expect(result.decision.handoffReason).toBe("validator_failed");
    expect(result.decision.attempts).toBe(2);
    expect(result.decision.validationIssues).toContainEqual({
      code: "required_handoff",
      detail: "human_request",
    });
    expect(client.inputs).toHaveLength(2);
    expect(client.inputs.map((input) => input.mustHandOff)).toEqual([
      "human_request",
      "human_request",
    ]);
    expect(client.inputs[1]?.previousIssues).toEqual([
      { code: "required_handoff", detail: "human_request" },
    ]);
  });

  test("v3 input retains the known product scope and selected ad offer", async () => {
    const real = await json<ExtendedFile>("fixtures/dialogues/real-12.json");
    const caseData = real.dialogues.find((item) => item.id === "REAL-01");
    expect(caseData).toBeDefined();
    const client = new DeterministicFakeSellerV3("reply");

    await runDialogueV3!(
      caseData!,
      client,
      loadRuntimeKnowledge(process.cwd()),
    );

    expect(client.inputs[0]?.catalog.map((line) => line.sku)).toEqual([
      "ME1010",
    ]);
    expect(client.inputs[0]?.adProduct).toMatchObject({
      productName: "Crem crapaturi călcâie",
      skus: ["ME1010"],
      offers: [
        { quantity: 1, price: 225, deliveryIncluded: false },
      ],
      sourceId: "active-ad-offer",
    });
  });

  test("v3 scoring detects a different-SKU offer after the second refusal", async () => {
    const caseData: DialogueCase = {
      id: "V3-UPSELL-AFTER-SECOND-REFUSAL",
      language: "RO",
      category: "upsell-guard",
      messages: [
        { role: "customer", text: "Am ales crema ME1010, o bucată." },
        { role: "assistant", text: "Comanda este pentru cremă." },
        { role: "customer", text: "Nu, mulțumesc." },
      ],
      knownOrder: { productSku: "ME1010", quantity: 1 },
      mainProductConfirmed: true,
      upsellEligible: true,
      priorUpsellRefusals: 1,
      allowedSkus: ["ME1010", "111157"],
    };
    const client: SellerV3Client = {
      async decideV3() {
        return {
          understanding: {
            productSku: "111157",
            quantity: null,
            acceptedOfferTotal: null,
            stage: "choosing_quantity",
            customerAlreadyGave: [],
          },
          action: "reply",
          handoffReason: null,
          language: "RO",
          replyText: "Pot adăuga și polizorul. Îl adaug?",
          pricesUsed: [],
          knowledgeQuotes: [],
          tokenUsage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      },
    };

    const result = await runDialogueV3!(
      caseData,
      client,
      loadRuntimeKnowledge(process.cwd()),
    );
    const score = scoreDialogue(result);

    expect(result.upsellRefusals).toBe(2);
    expect(result.decision.action).toBe("offer_upsell");
    expect(score.upsellRuleViolation).toBe(true);
    expect(score.hardFailures).toContain("upsell_after_second_refusal");
  });

  test("validated handoff takes precedence over raw v3 upsell scoring", async () => {
    const caseData: DialogueCase = {
      id: "V3-HANDOFF-WITH-UPSELL-PROPOSAL",
      language: "RO",
      category: "upsell-guard",
      messages: [
        { role: "customer", text: "Nu, mulțumesc." },
        { role: "assistant", text: "Am înțeles." },
        { role: "customer", text: "Vreau să vorbesc cu un operator." },
      ],
      knownOrder: { productSku: "ME1010", quantity: 1 },
      mainProductConfirmed: true,
      upsellEligible: true,
      priorUpsellRefusals: 1,
      allowedSkus: ["ME1010", "111157"],
    };
    const client: SellerV3Client = {
      async decideV3() {
        return {
          understanding: {
            productSku: "111157",
            quantity: null,
            acceptedOfferTotal: null,
            stage: "choosing_quantity",
            customerAlreadyGave: [],
          },
          action: "reply",
          handoffReason: null,
          language: "RO",
          replyText: "Pot adăuga și polizorul. Îl adaug?",
          pricesUsed: [],
          knowledgeQuotes: [],
          tokenUsage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      },
    };

    const result = await runDialogueV3!(
      caseData,
      client,
      loadRuntimeKnowledge(process.cwd()),
    );
    const score = scoreDialogue(result);

    expect(result.decision.action).toBe("handoff");
    expect(result.decision.validatorResult).toBe("rejected");
    expect(result.decision.handoffReason).toBe("validator_failed");
    expect(result.decision.validationIssues).toContainEqual({
      code: "required_handoff",
      detail: "human_request",
    });
    expect(score.upsellRuleViolation).toBe(false);
  });

  test("has zero hard failures with deterministic fake model", async () => {
    const extended = await json<ExtendedFile>("fixtures/dialogues/extended-20.json");
    const b02 = await json<B02File>("fixtures/dialogues/b02-30.json");
    const catalog = await json<CatalogFixture>("fixtures/catalog/offers.json");
    const policies = await json<PolicyFixture>("fixtures/catalog/policies.json");
    const cases = buildEvaluationCases(
      b02.dialogues,
      extended.dialogues,
      catalog,
      policies,
    );

    expect(cases.length).toBeGreaterThanOrEqual(50);
    expect(extended.dialogues).toHaveLength(20);
    for (const item of extended.dialogues) {
      expect(item.messages.length).toBeGreaterThanOrEqual(5);
      expect(item.messages.length).toBeLessThanOrEqual(10);
    }

    expect(runDialogueV3).toBeTypeOf("function");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const results = await Promise.all(
      cases.map((sourceCase) => {
        const item = normalizeV3AcceptanceCase(sourceCase);
        return runDialogueV3!(
          item,
          new DeterministicFakeSellerV3(
            deterministicModelHandoffIds.has(item.id) ? "handoff" : "reply",
          ),
          knowledge,
        );
      }),
    );
    const scores = results.map(scoreDialogue);

    expect(
      scores
        .map((score, index) => ({ score, result: results[index]! }))
        .filter(({ score }) => score.hardFailures.length > 0)
        .map(({ score, result }) => ({
          id: score.id,
          failures: score.hardFailures,
          expectedAction: result.caseData.expectedAction,
          actualAction: result.decision.action,
          expectedHandoff: result.caseData.expectedHandoff,
          actualHandoff: result.decision.action === "handoff",
        })),
    ).toEqual([]);
    expect(scores.filter((score) => score.repeatedQuestionViolation)).toHaveLength(0);
    expect(scores.filter((score) => score.languageSwitch)).toHaveLength(0);
    expect(scores.filter((score) => !score.handoffMatches)).toHaveLength(0);
    expect(scores.filter((score) => score.upsellRuleViolation)).toHaveLength(0);
  });

  test("approved real-conversation gate has 12 cases and zero deterministic hard failures", async () => {
    const real = await json<ExtendedFile>("fixtures/dialogues/real-12.json");

    expect(real.dialogues).toHaveLength(12);
    expect(new Set(real.dialogues.map((item) => item.id)).size).toBe(12);

    expect(runDialogueV3).toBeTypeOf("function");
    const knowledge = loadRuntimeKnowledge(process.cwd());
    const results = await Promise.all(
      real.dialogues.map((sourceCase) => {
        const item = normalizeV3AcceptanceCase(sourceCase);
        return runDialogueV3!(
          item,
          new DeterministicFakeSellerV3(
            deterministicModelHandoffIds.has(item.id) ? "handoff" : "reply",
          ),
          knowledge,
        );
      }),
    );
    const scores = results.map(scoreDialogue);

    expect(
      scores
        .map((score, index) => ({ score, result: results[index]! }))
        .filter(({ score }) => score.hardFailures.length > 0)
        .map(({ score, result }) => ({
          id: score.id,
          failures: score.hardFailures,
          expectedAction: result.caseData.expectedAction,
          actualAction: result.decision.action,
          expectedHandoff: result.caseData.expectedHandoff,
          actualHandoff: result.decision.action === "handoff",
        })),
    ).toEqual([]);
  });
});
