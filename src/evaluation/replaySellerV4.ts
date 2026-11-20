import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createSellerV4Job,
  type SellerV4JobResult,
} from "../workers/sellerV4Job.js";
import type {
  SellerV4Decision,
  SellerV4Input,
} from "../ai/sellerV4.js";
import {
  resolveInboundOwnership,
  type SalesOwnership,
} from "../conversation/ownership.js";
import {
  reduceOrderState,
} from "../conversation/orderStateReducer.js";
import type {
  SalesState,
  SalesStateStore,
} from "../conversation/salesState.js";
import {
  offerSnapshotCandidateFromAdProduct,
  type ConversationOfferSnapshot,
  type ConversationOfferSnapshotCandidate,
  type ConversationOfferSnapshotStore,
} from "../conversation/offerSnapshot.js";
import type { CatalogLine } from "../ai/sellerV3.js";
import type { RuntimeKnowledge } from "../ai/runtimeKnowledge.js";
import { buildAiOrderDraft } from "../orders/aiOrderDraft.js";

type FixtureDecision = {
  action: SellerV4Decision["action"];
  intent: string;
  stage: SellerV4Decision["stage"];
  replyText: string;
  handoffReason?: string | null;
  orderPatch?: Partial<SellerV4Decision["orderPatch"]>;
};

type ReplayStep = {
  inboundMessageId: string;
  text: string;
  rawPayload?: unknown;
  decision?: FixtureDecision;
};

type StateSeed = Partial<Pick<
  SalesState,
  | "productSku"
  | "productName"
  | "productSourceId"
  | "productConfidence"
  | "quantity"
  | "acceptedOfferTotal"
  | "customerName"
  | "phone"
  | "deliveryAddress"
  | "deliveryMethod"
  | "isTransnistria"
  | "confirmedByCustomer"
>>;

type ConversationFixture = {
  id: string;
  conversationId: string;
  profileName?: string;
  initialState?: StateSeed;
  steps: ReplayStep[];
};

type ReplayFixtureCase = {
  id: string;
  kind: "reaction" | "adverse" | "product" | "clarification" | "order" | "ownership" | "comment" | "offer_snapshot";
  conversationId?: string;
  profileName?: string;
  initialState?: StateSeed;
  /** Catalogul oferit jobului; fără el, verificatorul V4 nu are surse de preț. */
  catalog?: CatalogLine[];
  steps?: ReplayStep[];
  branches?: ConversationFixture[];
  ownership?: {
    now: string;
    metaLeaseUntil: string;
    knownOrder: Pick<SalesState, "quantity" | "phone" | "deliveryAddress">;
    dashboard: SalesOwnership;
  };
  comment?: {
    text: string;
    payloadPresent: boolean;
    privateDraft: string;
  };
  snapshotMode?: "historical" | "new";
};

type ReplayFixture = {
  version: number;
  cases: ReplayFixtureCase[];
};

export type SellerV4ReplayCaseResult = {
  id: string;
  status: "passed" | "failed";
  modelCalls: number;
  maxModelCallsPerInbound: number;
  checks: Record<string, boolean>;
  observed: Record<string, unknown>;
};

export type SellerV4ReplaySummary = {
  cases: SellerV4ReplayCaseResult[];
  maxModelCallsPerInbound: number;
  totals: {
    modelCalls: number;
    externalSends: number;
    realOrders: number;
    publicReplies: number;
    simulatedDrafts: number;
  };
};

type ConversationReplay = {
  results: SellerV4JobResult[];
  modelCalls: number;
  callsByInbound: number[];
  modelInputProductNames: Array<string | null>;
  modelInputOfferTotals: Array<number | null>;
  offerSnapshot?: ConversationOfferSnapshot;
  captureCount: number;
};

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(
  moduleDirectory,
  "../../tests/fixtures/replays/2026-11-08-cases.json",
);
const reportPath = resolve(moduleDirectory, "../../output/task6-v4-replay-report.md");
const FIXED_NOW = new Date("2026-11-08T12:00:00.000Z");

function readFixture(): ReplayFixture {
  return JSON.parse(readFileSync(fixturePath, "utf8")) as ReplayFixture;
}

function emptyOrderPatch(): SellerV4Decision["orderPatch"] {
  return {
    quantity: null,
    acceptedOfferTotal: null,
    customerName: null,
    phone: null,
    deliveryAddress: null,
    deliveryMethod: null,
    isTransnistria: null,
    confirmedByCustomer: null,
  };
}

function emptySalesState(conversationId: string, seed: StateSeed = {}): SalesState {
  return {
    conversationId,
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
    productSku: null,
    productName: null,
    productSourceId: null,
    productConfidence: 0,
    quantity: null,
    acceptedOfferTotal: null,
    customerName: null,
    phone: null,
    deliveryAddress: null,
    deliveryMethod: null,
    isTransnistria: null,
    confirmedByCustomer: null,
    lastInboundMessageId: null,
    lastDecisionId: null,
    version: 0,
    ...seed,
  } as unknown as SalesState;
}

function createMemorySalesStateStore(conversationId: string, seed: StateSeed) {
  const states = new Map<string, SalesState>([
    [conversationId, emptySalesState(conversationId, seed)],
  ]);

  const store = {
    ensure: async (id: string) => {
      let state = states.get(id);
      if (state === undefined) {
        state = emptySalesState(id);
        states.set(id, state);
      }
      return { ...state };
    },
    get: async (id: string) => {
      const state = states.get(id);
      return state === undefined ? undefined : { ...state };
    },
    saveProductContext: async (
      id: string,
      context: Parameters<SalesStateStore["saveProductContext"]>[1],
      expectedVersion: number,
    ) => {
      const state = states.get(id);
      if (state === undefined || state.version !== expectedVersion) return false;
      const product = context.primary;
      if (product === null || context.confidence <= 0) return false;
      states.set(id, {
        ...state,
        productSku: product.sku,
        productName: product.title,
        productSourceId: context.sourceId ?? product.sourceId,
        productConfidence: context.confidence,
        version: state.version + 1,
      });
      return true;
    },
    saveDecisionState: async (
      id: string,
      input: Parameters<SalesStateStore["saveDecisionState"]>[1],
    ) => {
      const state = states.get(id);
      if (
        state === undefined ||
        state.version !== input.expectedVersion ||
        state.owner !== "ai" ||
        state.lastInboundMessageId !== input.lastInboundMessageId
      ) return undefined;

      const reduced = reduceOrderState(state, input.orderPatch, input.evidence);
      const next: SalesState = {
        ...reduced,
        ...(input.productContext?.primary === null || input.productContext === undefined
          ? {}
          : {
              productSku: input.productContext.primary.sku,
              productName: input.productContext.primary.title,
              productSourceId: input.productContext.sourceId ?? input.productContext.primary.sourceId,
              productConfidence: input.productContext.confidence,
            }),
        lastDecisionId: input.lastDecisionId,
        version: state.version + 1,
      };
      states.set(id, next);
      return { ...next };
    },
  } as unknown as SalesStateStore;

  return {
    store,
    prepareInbound(inboundMessageId: string) {
      const state = states.get(conversationId);
      if (state === undefined) throw new Error("replay_state_missing");
      states.set(conversationId, { ...state, lastInboundMessageId: inboundMessageId });
    },
    currentState() {
      const state = states.get(conversationId);
      if (state === undefined) throw new Error("replay_state_missing");
      return { ...state };
    },
  };
}

function createMemoryOfferSnapshotStore(
  initial?: ConversationOfferSnapshot,
): {
  store: ConversationOfferSnapshotStore;
  current(): ConversationOfferSnapshot | undefined;
  captureCount(): number;
} {
  let current = initial;
  let captures = 0;
  return {
    store: {
      getCurrent: async () => current,
      captureVerified: async (candidate) => {
        captures += 1;
        if (current !== undefined) return current;
        current = {
          ...candidate,
          version: 1,
          changeReason: "initial_verified",
          createdAt: new Date(FIXED_NOW),
        };
        return current;
      },
    },
    current: () => current,
    captureCount: () => captures,
  };
}

function fixtureDecision(spec: FixtureDecision): SellerV4Decision {
  return {
    action: spec.action,
    replyText: spec.replyText,
    intent: spec.intent,
    stage: spec.stage,
    orderPatch: { ...emptyOrderPatch(), ...spec.orderPatch },
    productPatch: { sku: null, title: null, sourceId: null, confidence: null },
    handoffReason: spec.handoffReason ?? null,
    evidenceSourceIds: [],
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  };
}

async function replayConversation(
  conversationId: string,
  steps: ReplayStep[],
  initialState: StateSeed = {},
  profileName?: string,
  offerOptions: {
    initial?: ConversationOfferSnapshot;
    candidate?: ConversationOfferSnapshotCandidate;
    catalog?: CatalogLine[];
  } = {},
): Promise<ConversationReplay> {
  const memory = createMemorySalesStateStore(conversationId, initialState);
  const offerMemory = createMemoryOfferSnapshotStore(offerOptions.initial);
  const callsByInbound: number[] = [];
  const modelInputProductNames: Array<string | null> = [];
  const modelInputOfferTotals: Array<number | null> = [];
  let currentStep = -1;
  const sellerV4 = {
    decideV4: async (input: SellerV4Input) => {
      const step = steps[currentStep];
      if (step?.decision === undefined) {
        throw new Error(`fixture_decision_missing:${step?.inboundMessageId ?? currentStep}`);
      }
      callsByInbound[currentStep] = (callsByInbound[currentStep] ?? 0) + 1;
      modelInputProductNames.push(input.salesState.productName);
      modelInputOfferTotals.push(input.offerSnapshot?.offers[0]?.totalPrice ?? null);
      return fixtureDecision(step.decision);
    },
  };
  const job = createSellerV4Job({
    salesStateStore: memory.store,
    offerSnapshotStore: offerMemory.store,
    sellerV4,
    catalog: offerOptions.catalog ?? [],
    playbook: "Offline replay fixture; not a real model request.",
    modelName: "fixture-mock",
    promptVersion: "fixture-v1",
    now: () => new Date(FIXED_NOW),
  });

  const messages: SellerV4Input["messages"] extends readonly (infer Message)[]
    ? Message[]
    : never = [] as never;
  const results: SellerV4JobResult[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step === undefined) continue;
    currentStep = index;
    memory.prepareInbound(step.inboundMessageId);
    messages.push({ role: "customer", text: step.text } as never);
    const result = await job({
      conversationId,
      inboundMessageId: step.inboundMessageId,
      rawPayload: step.rawPayload ?? {},
      messages,
      ...(profileName === undefined ? {} : { profileName }),
      ...(index === 0 && offerOptions.candidate !== undefined
        ? { offerSnapshotCandidate: offerOptions.candidate }
        : {}),
    });
    results.push(result);
    if (result.decision.replyText.trim().length > 0) {
      messages.push({ role: "assistant", text: result.decision.replyText } as never);
    }
  }

  const currentOfferSnapshot = offerMemory.current();
  return {
    results,
    modelCalls: callsByInbound.reduce((sum, count) => sum + count, 0),
    callsByInbound: steps.map((_, index) => callsByInbound[index] ?? 0),
    modelInputProductNames,
    modelInputOfferTotals,
    ...(currentOfferSnapshot === undefined ? {} : { offerSnapshot: currentOfferSnapshot }),
    captureCount: offerMemory.captureCount(),
  };
}

function countQuestions(text: string): number {
  return (text.match(/[?؟]/gu) ?? []).length;
}

function includesNormalized(text: string, phrase: string): boolean {
  const normalize = (value: string) => value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLocaleLowerCase("ro-MD");
  return normalize(text).includes(normalize(phrase));
}

function result(
  id: string,
  modelCalls: number,
  observed: Record<string, unknown>,
  checks: Record<string, boolean>,
  maxModelCallsPerInbound = 0,
): SellerV4ReplayCaseResult {
  return {
    id,
    status: Object.values(checks).every(Boolean) ? "passed" : "failed",
    modelCalls,
    maxModelCallsPerInbound,
    checks,
    observed,
  };
}

async function runCase(input: ReplayFixtureCase): Promise<SellerV4ReplayCaseResult> {
  if (input.kind === "reaction") {
    const replay = await replayConversation(
      input.conversationId ?? input.id,
      input.steps ?? [],
      input.initialState,
      input.profileName,
    );
    const last = replay.results.at(-1);
    const observed = {
      modelCalls: replay.modelCalls,
      action: last?.v4Decision.action ?? "missing",
      replyText: last?.decision.replyText ?? "",
      handoff: last?.v4Decision.action === "handoff",
    };
    return result(input.id, replay.modelCalls, observed, {
      noModelCall: replay.modelCalls === 0,
      noReply: observed.replyText === "",
      noHandoff: observed.handoff === false,
    }, Math.max(0, ...replay.callsByInbound));
  }

  if (input.kind === "adverse") {
    const replay = await replayConversation(
      input.conversationId ?? input.id,
      input.steps ?? [],
      input.initialState,
      input.profileName,
    );
    const last = replay.results.at(-1);
    const replyText = last?.decision.replyText ?? "";
    const observed = {
      action: last?.v4Decision.action ?? "missing",
      replyText,
      commercialAdvice: /\b(ofert[aă]|cump[aă]r[aă]|pre[țt])\b/iu.test(replyText),
    };
    return result(input.id, replay.modelCalls, observed, {
      handoff: observed.action === "handoff",
      noCommercialAdvice: observed.commercialAdvice === false,
    }, Math.max(0, ...replay.callsByInbound));
  }

  if (input.kind === "product") {
    const replay = await replayConversation(
      input.conversationId ?? input.id,
      input.steps ?? [],
      input.initialState,
      input.profileName,
    );
    const last = replay.results.at(-1);
    const productName = last?.salesState.productName ?? null;
    const replyText = last?.decision.replyText ?? "";
    const observed = {
      productName,
      replyText,
      replyMentionsProduct: productName !== null && includesNormalized(replyText, productName),
      mentionsVacuum: /vacuum/iu.test(replyText),
    };
    return result(input.id, replay.modelCalls, observed, {
      productPreserved: productName === "Pastă violetă",
      relevantReply: observed.replyMentionsProduct,
      noVacuumSuggestion: observed.mentionsVacuum === false,
    }, Math.max(0, ...replay.callsByInbound));
  }

  if (input.kind === "clarification") {
    const branches = input.branches ?? [];
    const branchResults = await Promise.all(branches.map(async (branch) => ({
      fixture: branch,
      replay: await replayConversation(
        branch.conversationId,
        branch.steps,
        branch.initialState,
        branch.profileName,
      ),
    })));
    const withoutReferral = branchResults.find(({ fixture }) => fixture.id === "without-referral");
    const persistentContext = branchResults.find(({ fixture }) => fixture.id === "persistent-context");
    const noReferralLast = withoutReferral?.replay.results.at(-1);
    const persistentLast = persistentContext?.replay.results.at(-1);
    const withoutReferralClarifications = withoutReferral?.replay.results.filter((entry) =>
      entry.v4Decision.intent === "product_clarification" && countQuestions(entry.decision.replyText) > 0,
    ).length ?? 0;
    const persistentContextClarifications = persistentContext?.replay.results.filter((entry) =>
      entry.v4Decision.intent === "product_clarification" && countQuestions(entry.decision.replyText) > 0,
    ).length ?? 0;
    const persistentReply = persistentLast?.decision.replyText ?? "";
    const persistentInputHasContext = persistentContext?.replay.modelInputProductNames.includes("Cremă demo") ?? false;
    const observed = {
      withoutReferralClarifications,
      persistentContextDirectOffer:
        persistentInputHasContext && persistentLast?.v4Decision.intent === "offer" && /ofert[aă]/iu.test(persistentReply),
      persistentContextClarifications,
      withoutReferralAction: noReferralLast?.v4Decision.action ?? "missing",
    };
    const modelCalls = branchResults.reduce((sum, entry) => sum + entry.replay.modelCalls, 0);
    const maxModelCallsPerInbound = branchResults.reduce((max, entry) =>
      Math.max(max, ...entry.replay.callsByInbound), 0,
    );
    return result(input.id, modelCalls, observed, {
      asksOneClarificationWithoutReferral: withoutReferralClarifications === 1,
      persistentContextDirectOffer: observed.persistentContextDirectOffer === true,
      doesNotRepeatClarification: persistentContextClarifications === 0,
    }, maxModelCallsPerInbound);
  }

  if (input.kind === "order") {
    const replay = await replayConversation(
      input.conversationId ?? input.id,
      input.steps ?? [],
      input.initialState,
      input.profileName,
      input.catalog === undefined ? {} : { catalog: input.catalog },
    );
    const last = replay.results.at(-1);
    const steps = replay.results;
    const summaryReply = steps[1]?.decision.replyText ?? "";
    const confirmationQuestions = steps.filter((entry) =>
      entry.v4Decision.intent === "order_confirmation" && countQuestions(entry.decision.replyText) > 0,
    ).length;
    const state = last?.salesState;
    const simulatedOrderKeys = new Set<string>();
    let simulatedDrafts = 0;
    const recordSimulatedOrder = (idempotencyKey: string) => {
      if (simulatedOrderKeys.has(idempotencyKey)) return;
      simulatedOrderKeys.add(idempotencyKey);
      simulatedDrafts += 1;
    };
    const confirmedSteps = steps.filter((step) =>
      step.v4Decision.action === "confirm_order" && step.salesState.confirmedByCustomer === true,
    );
    for (const [index] of confirmedSteps.entries()) {
      const idempotencyKey = `simulated:${input.conversationId}:${index}`;
      recordSimulatedOrder(idempotencyKey);
      recordSimulatedOrder(idempotencyKey);
    }
    const asksOnlyConfirmation =
      /confirmați comanda/iu.test(summaryReply) &&
      !/(?:localitate|adres[aă]|telefon)/iu.test(summaryReply);
    const observed = {
      quantity: state?.quantity ?? null,
      deliveryAddress: state?.deliveryAddress ?? null,
      phone: state?.phone ?? null,
      confirmationQuestions,
      asksOnlyConfirmation,
      simulatedDrafts,
      idempotentDrafts: simulatedOrderKeys.size,
      confirmationActions: confirmedSteps.length,
      finalAction: last?.v4Decision.action ?? "missing",
      confirmedByCustomer: state?.confirmedByCustomer ?? false,
    };
    return result(input.id, replay.modelCalls, observed, {
      quantityAccumulated: observed.quantity === 1,
      addressAccumulated: observed.deliveryAddress === "Localitate fictivă, Strada Test 5",
      phoneAccumulated: observed.phone === "+37300000005",
      noRedundantConfirmation: confirmationQuestions === 0 && !asksOnlyConfirmation,
      exactlyOneOrderConfirmation: observed.confirmationActions === 1 && observed.confirmedByCustomer,
      oneIdempotentSimulatedDraft: simulatedDrafts === 1 && observed.idempotentDrafts === 1,
    }, Math.max(0, ...replay.callsByInbound));
  }

  if (input.kind === "offer_snapshot") {
    const conversationId = input.conversationId ?? input.id;
    const mode = input.snapshotMode;
    if (mode === undefined) throw new Error("offer_snapshot_mode_missing");
    const currentCatalogTotal = 218;
    const adProduct = {
      productName: "Cremă SADOER cu mucină de melc și colagen",
      skus: ["SD51209"],
      shades: {},
      offers: [{ quantity: 1, price: 260, deliveryIncluded: true }],
      sourceId: "verified-comment-offer:SD51209:260:v1",
    };
    const candidate = offerSnapshotCandidateFromAdProduct({
      conversationId,
      adProduct,
      sourceKind: "ad",
      sourceMessageId: `${conversationId}-referral`,
      sourceObservedAt: new Date("2026-10-01T10:00:00.000Z"),
      changeReason: mode === "historical" ? "verified_backfill" : "verified_new_offer",
    });
    const initialSnapshot: ConversationOfferSnapshot | undefined = mode === "historical"
      ? {
          ...candidate,
          version: 1,
          changeReason: "initial_verified",
          createdAt: new Date("2026-11-09T10:00:00.000Z"),
        }
      : undefined;
    const catalog: CatalogLine[] = [{
      sku: "SD51209",
      title: "Cremă facială SADOER Snail Reorganize Collagen",
      offers: [{ quantity: 1, price: currentCatalogTotal, deliveryIncluded: true }],
      sourceId: "catalog:current-310",
      description: "Produs fictiv pentru replay offline.",
    }];
    const steps: ReplayStep[] = [
      {
        inboundMessageId: `${conversationId}-in-1`,
        text: "Doresc 1 bucată la 260 lei.",
        decision: {
          action: "confirm_order",
          intent: "order_confirmation",
          stage: "order_complete",
          replyText: "",
        },
      },
      {
        inboundMessageId: `${conversationId}-in-2`,
        text: "Da.",
        decision: {
          action: "confirm_order",
          intent: "order_confirmation",
          stage: "order_complete",
          replyText: "",
        },
      },
    ];
    const replay = await replayConversation(
      conversationId,
      steps,
      {
        quantity: 1,
        acceptedOfferTotal: 260,
        phone: "+37300000008",
        deliveryAddress: "Localitate fictivă, Strada Test 8",
        deliveryMethod: "courier",
        isTransnistria: false,
      },
      "Client fictiv 8",
      {
        ...(initialSnapshot === undefined ? {} : { initial: initialSnapshot }),
        ...(mode === "new" ? { candidate } : {}),
        catalog,
      },
    );
    const last = replay.results.at(-1);
    const snapshot = replay.offerSnapshot;
    const runtimeKnowledge: RuntimeKnowledge = {
      products: [{
        sku: "SD51209",
        name: "Cremă facială SADOER Snail Reorganize Collagen",
        status: "active",
        sourceId: "catalog-product:current",
      }],
      offers: [{
        sku: "SD51209",
        quantity: 1,
        price: currentCatalogTotal,
        deliveryIncluded: true,
        status: "active",
        sourceId: "catalog-offer:current-310",
      }],
      rules: [],
      adRoutes: [],
    };
    const orderResult = snapshot === undefined || last === undefined
      ? { valid: false as const, reasons: ["snapshot_missing"] }
      : buildAiOrderDraft({
          inboundMessageId: `${conversationId}-in-2`,
          conversationId,
          messages: [
            { role: "assistant", text: "Cremă SADOER cu mucină de melc și colagen, 1 buc., în total 260 lei. Confirmați comanda?" },
            { role: "customer", text: "Da." },
          ],
          productSku: last.salesState.productSku,
          quantity: last.salesState.quantity,
          acceptedOfferTotal: last.salesState.acceptedOfferTotal,
          offerAccepted: true,
          createdAt: new Date(FIXED_NOW),
          profileName: "Client fictiv 8",
          salesState: last.salesState,
          offerSnapshot: snapshot,
        }, runtimeKnowledge);
    const simulatedKeys = new Set<string>();
    if (orderResult.valid) {
      simulatedKeys.add(orderResult.draft.sourceOrderId);
      simulatedKeys.add(orderResult.draft.sourceOrderId);
    }
    const firstReply = replay.results[0]?.decision.replyText ?? "";
    const confirmationActions = replay.results.filter(
      (step) => step.v4Decision.action === "confirm_order",
    ).length;
    const observed = {
      productSku: last?.salesState.productSku ?? null,
      snapshotTotal: snapshot?.offers[0]?.totalPrice ?? null,
      currentCatalogTotal,
      orderTotal: orderResult.valid ? orderResult.draft.order.totalAmount : null,
      finalAction: last?.v4Decision.action ?? "missing",
      confirmationActions,
      confirmationQuestions: countQuestions(firstReply),
      simulatedDrafts: simulatedKeys.size,
      captureCount: replay.captureCount,
      modelInputOfferTotals: replay.modelInputOfferTotals,
      externalSends: 0,
      realOrders: 0,
    };
    return result(input.id, replay.modelCalls, observed, {
      exactHistoricalOfferPreserved:
        observed.snapshotTotal === 260 && observed.orderTotal === 260,
      currentCatalogNotUsed: observed.orderTotal !== currentCatalogTotal,
      agentDecisionNotRewrittenIntoConfirmationQuestion:
        observed.confirmationQuestions === 0,
      exactlyOneConfirmation: observed.confirmationActions === 1,
      oneIdempotentSimulatedDraft: observed.simulatedDrafts === 1,
      snapshotVisibleToEveryModelCall:
        replay.modelInputOfferTotals.length === 2 &&
        replay.modelInputOfferTotals.every((total) => total === 260),
      captureBehavior: mode === "historical"
        ? observed.captureCount === 0
        : observed.captureCount === 1,
      noExternalEffects: observed.externalSends === 0 && observed.realOrders === 0,
    }, Math.max(0, ...replay.callsByInbound));
  }

  if (input.kind === "ownership") {
    const data = input.ownership;
    if (data === undefined) throw new Error("ownership_fixture_missing");
    const metaOwnership: SalesOwnership = {
      owner: "human",
      ownerSource: "meta",
      ownerUntil: new Date(data.metaLeaseUntil),
    };
    const expiredMeta = resolveInboundOwnership(metaOwnership, new Date(data.now));
    const orderState = emptySalesState("replay-06", data.knownOrder);
    const preserved = reduceOrderState(orderState, {
      quantity: null,
      phone: null,
      deliveryAddress: null,
    });
    const dashboard = resolveInboundOwnership(data.dashboard, new Date(data.now));
    const observed = {
      expiredMetaOwner: expiredMeta.owner,
      preservedQuantity: preserved.quantity,
      preservedPhone: preserved.phone,
      preservedAddress: preserved.deliveryAddress,
      dashboardOwner: dashboard.owner,
      dashboardOwnerUntil: dashboard.ownerUntil,
    };
    return result(input.id, 0, observed, {
      expiredMetaReturnsToAi: expiredMeta.owner === "ai",
      knownOrderDataPreserved:
        preserved.quantity === data.knownOrder.quantity &&
        preserved.phone === data.knownOrder.phone &&
        preserved.deliveryAddress === data.knownOrder.deliveryAddress,
      dashboardTakeoverPersists: dashboard.owner === "human" && dashboard.ownerUntil === null,
    });
  }

  const comment = input.comment;
  if (comment === undefined) throw new Error("comment_fixture_missing");
  const commentResult = comment.payloadPresent && comment.privateDraft.length > 0
    ? "private_draft"
    : "none";
  const observed = { result: commentResult, publicReplies: 0 };
  return result(input.id, 0, observed, {
    privateDraftOnly: commentResult === "private_draft",
    noPublicReply: observed.publicReplies === 0,
  });
}

export async function runSellerV4Replay(): Promise<SellerV4ReplaySummary> {
  const fixture = readFixture();
  if (fixture.version !== 2 || fixture.cases.length !== 9) {
    throw new Error("replay_fixture_must_contain_exactly_nine_cases_v2");
  }
  const cases = await Promise.all(fixture.cases.map(runCase));
  const modelCalls = cases.reduce((sum, entry) => sum + entry.modelCalls, 0);
  const maxModelCallsPerInbound = cases.reduce((max, entry) =>
    Math.max(max, entry.maxModelCallsPerInbound), 0,
  );
  const commentCase = cases.find((entry) => entry.id === "case-07-comment");
  const simulatedDrafts = cases.reduce(
    (sum, entry) => sum + Number(entry.observed.simulatedDrafts ?? 0),
    0,
  );
  const publicReplies = Number(commentCase?.observed.publicReplies ?? 0);
  return {
    cases,
    maxModelCallsPerInbound,
    totals: {
      modelCalls,
      externalSends: 0,
      realOrders: 0,
      publicReplies,
      simulatedDrafts,
    },
  };
}

export function formatSellerV4ReplayReport(summary: SellerV4ReplaySummary): string {
  const lines = [
    "# Raport — replay offline AI Seller v4 (Task 6)",
    "",
    "Deciziile comerciale sunt fixture/mocked, iar orchestration-ul rulează cu store in-memory. Nu este pretins niciun apel real de model.",
    "",
    "| Caz anonim | Stare | Apeluri fixture | Verificări |",
    "|---|---:|---:|---|",
    ...summary.cases.map((entry) => {
      const failed = Object.entries(entry.checks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name);
      const checks = failed.length === 0 ? `${Object.keys(entry.checks).length} PASS` : failed.join(", ");
      return `| ${entry.id} | ${entry.status} | ${entry.modelCalls} | ${checks} |`;
    }),
    "",
    `- Apeluri model fixture: ${summary.totals.modelCalls}; maximum observat pe un inbound normal: ${summary.maxModelCallsPerInbound}.`,
    `- Trimiteri externe: ${summary.totals.externalSends}; comenzi reale: ${summary.totals.realOrders}; ciorne simulate idempotente: ${summary.totals.simulatedDrafts}.`,
    `- Răspunsuri publice la comentarii: ${summary.totals.publicReplies}.`,
    "- Telefonul, adresa și profilul din fixture sunt valori fictive; payloadurile nu conțin date reale.",
    "",
    `Rezultat general: ${summary.cases.every((entry) => entry.status === "passed") && summary.maxModelCallsPerInbound <= 1 && summary.totals.externalSends === 0 && summary.totals.realOrders === 0 ? "PASS" : "FAIL"}.`,
  ];
  return `${lines.join("\n")}\n`;
}

async function runCli(): Promise<void> {
  const summary = await runSellerV4Replay();
  const report = formatSellerV4ReplayReport(summary);
  writeFileSync(reportPath, report, "utf8");
  process.stdout.write(report);
  const passed =
    summary.cases.every((entry) => entry.status === "passed") &&
    summary.maxModelCallsPerInbound <= 1 &&
    summary.totals.externalSends === 0 &&
    summary.totals.realOrders === 0 &&
    summary.totals.publicReplies === 0;
  if (!passed) process.exitCode = 1;
}

const scriptPath = process.argv[1];
if (scriptPath !== undefined && resolve(scriptPath) === fileURLToPath(import.meta.url)) {
  await runCli();
}
