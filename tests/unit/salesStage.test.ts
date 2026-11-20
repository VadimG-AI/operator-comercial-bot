import { describe, expect, test } from "vitest";

import {
  SELLER_V3_STAGE_VALUES,
  isFollowUpEligibleStage,
  isNewOrderCompletion,
  isNewSalesRequest,
  type SellerV3Stage,
} from "../../src/ai/salesStage.js";

const stageEligibility = [
  ["first_question", true],
  ["prices_already_given", true],
  ["choosing_quantity", true],
  ["collecting_order_data", true],
  ["order_complete", false],
  ["refused", false],
  ["postponed", true],
  ["thanks_or_vague", true],
  ["product_question", true],
  ["general_question", true],
  ["complaint_or_problem", false],
  ["unclear", false],
] as const satisfies readonly (readonly [SellerV3Stage, boolean])[];

describe("seller v3 sales stages", () => {
  test("keeps the controlled stage values in one authoritative list", () => {
    expect(SELLER_V3_STAGE_VALUES).toEqual(stageEligibility.map(([stage]) => stage));
  });

  test.each(stageEligibility)("marks %s as follow-up eligible: %s", (stage, eligible) => {
    expect(isFollowUpEligibleStage(stage)).toBe(eligible);
  });

  const terminalStages = ["order_complete", "refused"] as const;
  const acknowledgementFormulas = [
    "Окей.",
    "Mulțumesc frumos!",
    "Благодарю вас!",
  ] as const;
  const acknowledgementCases = terminalStages.flatMap((previousStage) =>
    acknowledgementFormulas.map((inboundText) => [previousStage, inboundText] as const),
  );
  const reopenExamples = [
    ["explicit Romanian question", "Dar câte bucăți sunt în set?", true],
    ["explicit Russian question", "А сколько штук в наборе?", true],
    ["explicit Romanian order intent", "Vreau să comand din nou.", true],
    ["explicit Russian order intent", "Хочу заказать.", true],
    ["substantive Romanian request", "Mai vreau crema pentru mama.", true],
    ["substantive Russian request", "Еще нужен крем для мамы.", true],
    ["Romanian acknowledgement", "Bine, am înțeles.", false],
    ["Romanian thanks", "Mulțumesc!", false],
    ["Romanian emoji", "👍", false],
    ["Russian acknowledgement", "Хорошо, понял.", false],
    ["Russian thanks", "Спасибо!", false],
    ["Russian emoji", "👍", false],
    ["Romanian ok", "Ok.", false],
    ["Russian ok", "Ок.", false],
  ] as const;

  test.each(terminalStages)("recognizes only a new request after %s", (previousStage) => {
    for (const [label, inboundText, expected] of reopenExamples) {
      expect(isNewSalesRequest(previousStage, inboundText), `${previousStage}: ${label}`).toBe(expected);
    }
  });

  test("prevents a repeated order completion after acknowledgement but permits a new request", () => {
    expect(isNewOrderCompletion("order_complete", "order_complete", "Mulțumesc")).toBe(false);
    expect(isNewOrderCompletion("order_complete", "order_complete", "Vreau să comand din nou.")).toBe(true);
    expect(isNewOrderCompletion(null, "order_complete", "Da, accept oferta.")).toBe(true);
  });

  test.each([
    ["polite thanks", "Mulțumesc pentru ajutor!", false],
    ["thanks with încă", "Încă o dată mulțumesc", false],
    ["negated order intent", "Nu vreau să comand din nou", false],
    ["vague postponement", "Mai vedem.", false],
    ["vague Romanian continuation", "Încă vedem.", false],
    ["product question", "Care este prețul pentru produs?", false],
    ["explicit Romanian order", "Vreau să comand din nou.", true],
    ["explicit Romanian product request", "Mai vreau crema pentru mama.", true],
    ["explicit Romanian additional product", "Încă o cremă pentru mama.", true],
    ["explicit Romanian additional quantity", "Încă 2 bucăți.", true],
    ["explicit Romanian repeated product", "Din nou crema pentru mama.", true],
    ["explicit Russian order", "Хочу заказать.", true],
    ["explicit Russian product request", "Еще нужен крем для мамы.", true],
    ["explicit Russian additional quantity", "Еще 2 штуки.", true],
    ["vague Russian continuation", "Еще посмотрим.", false],
    ["vague Russian postponement", "Еще подумаю.", false],
    ["incomplete Russian thought", "Еще нужно.", false],
    ["polite Russian thanks", "Спасибо за помощь!", false],
  ] as const)("uses explicit order intent after completion: %s", (_label, inboundText, expected) => {
    expect(isNewOrderCompletion("order_complete", "order_complete", inboundText)).toBe(expected);
  });

  test("keeps general new-sales classification independent from strict order completion", () => {
    expect(isNewSalesRequest("order_complete", "Mulțumesc pentru ajutor!")).toBe(true);
    expect(isNewOrderCompletion("order_complete", "order_complete", "Mulțumesc pentru ajutor!")).toBe(false);
  });

  test.each(acknowledgementCases)(
    "keeps acknowledgement %s terminal after %s",
    (previousStage, inboundText) => {
      expect(isNewSalesRequest(previousStage, inboundText)).toBe(false);
    },
  );

  test.each([
    null,
    "first_question",
    "prices_already_given",
    "choosing_quantity",
    "collecting_order_data",
    "postponed",
    "thanks_or_vague",
    "product_question",
    "general_question",
    "complaint_or_problem",
    "unclear",
  ] as const)("does not claim a terminal attempt reopened from %s", (previousStage) => {
    expect(isNewSalesRequest(previousStage, "Vreau să comand produsul.")).toBe(false);
  });
});
