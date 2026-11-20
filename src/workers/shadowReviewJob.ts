import type { Pool } from "pg";

import { buildSellerContext, type SellerRule } from "../ai/contextBuilder.js";
import {
  loadRuntimeKnowledge,
  PLAYBOOK_SOURCE_ID,
  resolveRuntimeContext,
  type RuntimeContext,
  type RuntimeKnowledge,
} from "../ai/runtimeKnowledge.js";
import {
  deriveConversationState,
  detectProvidedOrderFields,
  type ConversationMessage,
} from "../ai/conversationState.js";
import { generateSellerDecision } from "../ai/seller.js";
import { computeKnowledgeVersion } from "../ai/knowledgeVersion.js";
import { isCommentNoise } from "../ai/commentIntent.js";
import { productPageUrlFromText, type ProductPageContext } from "../ai/productPage.js";
import type { MetaPostContext } from "../channels/meta/postContext.js";
import { classifyMetaAttachmentPayload } from "../channels/meta/attachmentContext.js";
import type { MetaProfileChannel } from "../channels/meta/profile.js";
import {
  isFollowUpEligibleStage,
  isNewOrderCompletion,
  isNewSalesRequest,
  isTerminalSalesStage,
  type SellerV3Stage,
} from "../ai/salesStage.js";
import {
  buildCatalog,
  buildProductKnowledgeSources,
  chisinauStamp,
  decideSellerV3,
  hardHandoffReason,
  toSellerDecision,
  type CatalogLine,
  type AdProductHint,
  type SellerV3Client,
  type SellerV3Input,
} from "../ai/sellerV3.js";
import type { SellerV4Client } from "../ai/sellerV4.js";
import {
  claimDraftWindow,
  closeDraftWindow,
  completeDraftWindow,
  isCurrentGeneratingDraftWindow,
  operatorHandoffMappingForReason,
  recordOperatorHandoff,
  reopenDraftWindowForRetry,
  type OperatorHandoffReasonCode,
} from "../db/conversationWorkflowRepository.js";
export { operatorHandoffMappingForReason } from "../db/conversationWorkflowRepository.js";
import { evaluateSafety } from "../ai/safetyRules.js";
import type { AiModelClient, SellerDecision } from "../ai/types.js";
import type {
  SendPulseHistoryMessage,
  SendPulseReferralReader,
} from "../channels/sendpulse/historyClient.js";
import type {
  GenerateShadowReviewJobPayload,
  JobRecord,
} from "../queue/types.js";
import { scheduleFollowUps } from "./followUpJob.js";
import { redactPii, redactUnknown } from "./redactPii.js";
import { DeferredJobError } from "./runWorker.js";
import { createSellerV4Job, type SellerV4JobResult } from "./sellerV4Job.js";
import { createSalesStateStore } from "../conversation/salesState.js";
import {
  createConversationOfferSnapshotStore,
  offerSnapshotCandidateFromAdProduct,
} from "../conversation/offerSnapshot.js";
import {
  buildAiOrderDraft,
  persistPendingAiOrder,
  queueAutomaticAiOrderRegistration,
  type PendingAiOrderDraft,
} from "../orders/aiOrderDraft.js";
import {
  hasRepeatPurchaseIntent,
  loadUniquePriorCustomerFields,
} from "../orders/priorCustomerFields.js";
import {
  assertKnowledgeVersion,
  readRuntimeKnowledgeVersion,
  scheduleKnowledgeReplacementAttempt,
} from "../control/knowledgeVersionGuard.js";

// Notele de sistem ale Meta din conversație nu sunt mesaje către client.
const META_SYSTEM_NOTE =
  /took over this chat|transferred this chat|ии-агент|ai agent|ответил\(-а\) на объявление|replied to (?:an|your) ad|вы отвечаете на комментарий|добавлен автоматически/iu;

const META_ENTRY_MESSAGES = new Set(["incepe", "start", "get started", "начать"]);

export function buildHistoricalProductHint(
  context: RuntimeContext,
  knowledge: RuntimeKnowledge,
  groundedFallbackSku?: string,
): AdProductHint | undefined {
  if (context.contradictorySource) return undefined;
  const sku = context.knownOrder.productSku ?? groundedFallbackSku;
  if (typeof sku !== "string" || sku.trim().length === 0) return undefined;
  const product = knowledge.products.find((candidate) => candidate.sku === sku);
  if (product === undefined) return undefined;
  const offers = context.priceList
    .filter((offer) => offer.sku === sku && offer.status === "active")
    .map((offer) => ({
      quantity: offer.quantity,
      price: offer.price,
      deliveryIncluded: offer.deliveryIncluded,
    }));
  if (offers.length === 0) return undefined;

  return {
    productName: product.name,
    skus: [sku],
    shades: {},
    offers,
    ...(context.productDescription === undefined
      ? {}
      : { description: context.productDescription }),
    sourceId: product.sourceId,
  };
}

export function isConversationEntryMessage(text: string): boolean {
  const normalized = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("ro-MD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return META_ENTRY_MESSAGES.has(normalized);
}

type ConversationRow = {
  id: string;
  conversation_id: string;
  provider: string;
  channel: string;
  body: string | null;
  raw_payload: unknown;
  occurred_at: Date;
  created_at: Date;
};

type MessageRow = {
  id: string;
  direction: "inbound" | "outbound";
  body: string | null;
  occurred_at: Date;
  created_at: Date;
};

type ShadowReviewRow = {
  id: string;
};

const universalRules: readonly SellerRule[] = [
  {
    sourceId: "shadow-universal-rules-v1",
    text:
      "Use only confirmed information in this context. Do not invent products, SKUs, prices, effects, discounts, delivery terms, or order status. Do not make medical claims. Escalate medical questions, complaints, changes to existing orders, problems with an existing delivery, collaboration requests, and requests for a human operator. Answer general delivery and origin questions from the playbook. Ask at most one question.",
  },
];

function shadowReviewPayloadFor(job: JobRecord): GenerateShadowReviewJobPayload {
  if (job.jobType !== "GENERATE_SHADOW_REVIEW") {
    throw new Error(`Unsupported job type: ${job.jobType}`);
  }
  if (
    typeof job.payload !== "object" ||
    job.payload === null ||
    Array.isArray(job.payload)
  ) {
    throw new Error("Invalid GENERATE_SHADOW_REVIEW payload: expected an object");
  }
  const payload = job.payload as Record<string, unknown>;
  const keys = Object.keys(payload).sort();
  const isCurrentPayload =
    (keys.length === 2 && keys[0] === "conversationId" && keys[1] === "generation") ||
    (keys.length === 3 &&
      keys[0] === "conversationId" &&
      keys[1] === "generation" &&
      keys[2] === "replacementKnowledgeVersion");
  if (isCurrentPayload) {
    if (typeof payload.conversationId !== "string" || payload.conversationId.trim().length === 0) {
      throw new Error(
        "Invalid GENERATE_SHADOW_REVIEW payload: conversationId must be non-empty",
      );
    }
    if (
      typeof payload.generation !== "number" ||
      !Number.isSafeInteger(payload.generation) ||
      payload.generation < 1
    ) {
      throw new Error(
        "Invalid GENERATE_SHADOW_REVIEW payload: generation must be a positive safe integer",
      );
    }
    const markerProvided = keys.length === 3;
    let replacementKnowledgeVersion: string | undefined;
    if (markerProvided) {
      const marker = payload.replacementKnowledgeVersion;
      if (
        typeof marker !== "string" ||
        !/^[0-9a-f]{64}$/.test(marker)
      ) {
        throw new Error(
          "Invalid GENERATE_SHADOW_REVIEW payload: replacementKnowledgeVersion must be lowercase SHA-256 hex",
        );
      }
      replacementKnowledgeVersion = marker;
    }
    return {
      conversationId: payload.conversationId,
      generation: payload.generation,
      ...(replacementKnowledgeVersion === undefined ? {} : { replacementKnowledgeVersion }),
    };
  }
  if (keys.length === 1 && keys[0] === "inboundMessageId") {
    const inboundMessageId = payload.inboundMessageId;
    if (typeof inboundMessageId === "string" && inboundMessageId.trim().length > 0) {
      return { inboundMessageId };
    }
    throw new Error(
      "Invalid GENERATE_SHADOW_REVIEW payload: inboundMessageId must be non-empty",
    );
  }
  throw new Error(
    "Invalid GENERATE_SHADOW_REVIEW payload: expected conversationId/generation or legacy inboundMessageId",
  );
}

function isPageReplyAfter(
  messages: readonly SendPulseHistoryMessage[],
  occurredAt: Date,
): boolean {
  return messages.some(
    (message) =>
      message.occurredAt.getTime() > occurredAt.getTime() &&
      typeof message.text === "string" &&
      message.text.trim().length > 0 &&
      !META_SYSTEM_NOTE.test(message.text),
  );
}

function receiptFor(reviewId: string): string {
  return `shadow-review:${reviewId}`;
}

export function safeDecision(
  decision: SellerDecision,
  approvedSourceIds: readonly string[],
): SellerDecision {
  const redacted = redactUnknown(decision) as SellerDecision;
  const approvedSources = new Set(approvedSourceIds);
  // Source references are machine metadata. Only context-approved references
  // bypass text masking; fact values and all other free text remain redacted.
  return {
    ...redacted,
    sourceIds: decision.sourceIds.map((sourceId, index) =>
      approvedSources.has(sourceId) ? sourceId : redacted.sourceIds[index]!,
    ),
    factsUsed: redacted.factsUsed.map((fact, index) => {
      const sourceId = decision.factsUsed[index]!.sourceId;
      return approvedSources.has(sourceId) ? { ...fact, sourceId } : fact;
    }),
  };
}

function metaAdIdFor(rawPayload: unknown): string | undefined {
  const adId = (rawPayload as { referral?: { ad_id?: unknown } } | null)?.referral?.ad_id;
  return typeof adId === "string" && adId.trim().length > 0 ? adId.trim() : undefined;
}

export function adSearchHintFor(rawPayload: unknown): string | undefined {
  const title = (
    rawPayload as {
      referral?: { ads_context_data?: { ad_title?: unknown } };
    } | null
  )?.referral?.ads_context_data?.ad_title;
  return typeof title === "string" && title.trim().length > 0 ? title.trim() : undefined;
}

export function isMetaCommentEntry(rawPayload: unknown): boolean {
  return (
    typeof rawPayload === "object" &&
    rawPayload !== null &&
    !Array.isArray(rawPayload) &&
    (rawPayload as Record<string, unknown>).channel === "facebook_comment"
  );
}

export function commentPostIdFor(rawPayload: unknown): string | undefined {
  if (!isMetaCommentEntry(rawPayload)) return undefined;
  const record = rawPayload as {
    commentContext?: { postId?: unknown };
    referral?: { post_id?: unknown };
  };
  const value = record.commentContext?.postId ?? record.referral?.post_id;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function commentContextFailureReason(
  commentEntry: boolean,
  postContext: Pick<MetaPostContext, "title" | "landingUrl"> | undefined,
  adPage: ProductPageContext | undefined,
): string | undefined {
  if (!commentEntry) return undefined;
  if (postContext === undefined) return "comment_context_unavailable";
  const hasReadablePostTitle = postContext.title.trim().length > 0;
  if (!hasReadablePostTitle && (postContext.landingUrl === undefined || adPage === undefined)) {
    return "comment_landing_unavailable";
  }
  return undefined;
}

function providerContactIdFor(rawPayload: unknown): string | undefined {
  if (
    typeof rawPayload !== "object" ||
    rawPayload === null ||
    Array.isArray(rawPayload)
  ) {
    return undefined;
  }
  const providerContactId = (rawPayload as Record<string, unknown>).providerContactId;
  if (typeof providerContactId !== "string" || providerContactId.trim().length === 0) {
    return undefined;
  }
  return providerContactId.trim();
}

function metaProfileChannelFor(rawPayload: unknown): MetaProfileChannel {
  if (typeof rawPayload !== "object" || rawPayload === null || Array.isArray(rawPayload)) {
    return undefined;
  }
  const channel = (rawPayload as Record<string, unknown>).channel;
  if (channel === "instagram") return "instagram";
  if (channel === "messenger") return "messenger";
  return undefined;
}

export function shouldPrepareApprovalReply(
  decision: Pick<SellerDecision, "action" | "sendable">,
): boolean {
  return decision.sendable && decision.action !== "confirm_order";
}

export function escalationReasonForAction(
  action: "handoff" | "confirm_order",
): string {
  return action === "confirm_order"
    ? "order_confirmation_requires_operator"
    : "ai_handoff";
}

function safeHandoffFlags(
  reasonCode: OperatorHandoffReasonCode,
  language: string,
  orderWriteEnabled: boolean,
): {
  hasAttachment: boolean;
  requiresOrderLookup: boolean;
  requiresProductIdentification: boolean;
  orderWriteEnabled: boolean;
  language: "RO" | "RU" | "OTHER";
} {
  return {
    hasAttachment: reasonCode === "context_has_attachments",
    requiresOrderLookup: reasonCode === "change_order" || reasonCode === "logistics",
    requiresProductIdentification:
      reasonCode === "contradictory_source" ||
      reasonCode === "contradictory_offer" ||
      reasonCode === "unresolved_context" ||
      reasonCode === "unverified_origin",
    orderWriteEnabled,
    language: language === "RO" || language === "RU" ? language : "OTHER",
  };
}

export function createShadowReviewJobHandler(
  pool: Pool,
  modelClient: AiModelClient,
  modelName: string,
  promptVersion: string,
  runtimeKnowledge: RuntimeKnowledge = loadRuntimeKnowledge(process.cwd()),
  sendPulseHistoryClient?: SendPulseReferralReader,
  options: {
    replyMode?: "shadow" | "approval" | "live";
    autoRegisterOrders?: boolean;
    knowledgeVersion?: string;
    // Mesajele paginii din Meta (răspunsuri automate ale reclamelor), pe care webhookul nu le aduce.
    pageMessages?: (contactId: string) => Promise<SendPulseHistoryMessage[]>;
    productPageReader?: (url: string) => Promise<ProductPageContext>;
    postContextReader?: (postId: string) => Promise<MetaPostContext>;
    profileNameReader?: (
      contactId: string,
      channel: MetaProfileChannel,
    ) => Promise<string | undefined>;
    // Vânzătorul v3: modelul citește discuția și decide; codul doar verifică.
    sellerV3?: SellerV3Client;
    sellerEngine?: "v3" | "v4";
    sellerV4?: SellerV4Client;
  } = {},
) {
  const knowledgeVersion = options.knowledgeVersion ?? computeKnowledgeVersion(process.cwd());
  assertKnowledgeVersion(knowledgeVersion);
  let catalog: CatalogLine[] | undefined;
  const salesStateStore = createSalesStateStore(pool);
  const offerSnapshotStore = createConversationOfferSnapshotStore(pool);
  if (options.sellerEngine === "v4" && options.sellerV4 === undefined) {
    throw new Error("SELLER_ENGINE=v4 requires a SellerV4 client");
  }
  const sellerV4Job = options.sellerEngine === "v4" && options.sellerV4 !== undefined
    ? createSellerV4Job({
        salesStateStore,
        offerSnapshotStore,
        sellerV4: options.sellerV4,
        catalog: buildCatalog(runtimeKnowledge),
        playbook: runtimeKnowledge.playbook ?? "",
        modelName,
        promptVersion,
      })
    : undefined;
  return async (job: JobRecord): Promise<string> => {
    const payload = shadowReviewPayloadFor(job);
    const replacementKnowledgeVersion = "replacementKnowledgeVersion" in payload
      ? payload.replacementKnowledgeVersion
      : undefined;
    const replacementAttempt = replacementKnowledgeVersion !== undefined;
    let conversationId!: string;
    let generation!: number;
    let inboundMessageId: string;
    let client = await pool.connect();
    let transactionOpen = false;
    let clientReleased = false;
    let generationClaimed = false;

    try {
      await client.query("BEGIN");
      transactionOpen = true;
      if (!("inboundMessageId" in payload)) {
        conversationId = payload.conversationId;
        generation = payload.generation;
      }

      const publishedVersion = await readRuntimeKnowledgeVersion(client);
      if (publishedVersion === "") {
        await client.query("COMMIT");
        transactionOpen = false;
        throw new DeferredJobError(new Date(Date.now() + 30_000));
      }
      if (replacementAttempt && replacementKnowledgeVersion !== publishedVersion) {
        const latestInbound = await client.query<{ id: string }>(
          `SELECT id FROM messages WHERE conversation_id=$1 AND direction='inbound'
           ORDER BY occurred_at DESC, created_at DESC, id DESC LIMIT 1`,
          [conversationId],
        );
        const inboundId = latestInbound.rows[0]?.id;
        if (inboundId !== undefined) {
          const oldAttempt = await client.query<{ generation: string; status: string }>(
            `SELECT generation::text, status FROM knowledge_replacement_attempts
             WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
            [conversationId, inboundId, replacementKnowledgeVersion],
          );
          const old = oldAttempt.rows[0];
          if (
            old !== undefined &&
            Number(old.generation) === generation &&
            old.status === "scheduled"
          ) {
            await scheduleKnowledgeReplacementAttempt(client, {
              conversationId,
              inboundMessageId: inboundId,
              knowledgeVersion: publishedVersion,
              now: new Date(),
            });
          }
        }
        await client.query("COMMIT");
        transactionOpen = false;
        return "stale";
      }
      if (knowledgeVersion !== publishedVersion) {
        await client.query("COMMIT");
        transactionOpen = false;
        throw new DeferredJobError(new Date(Date.now() + 30_000));
      }

      if ("inboundMessageId" in payload) {
        const legacyAnchor = await client.query<{
          id: string;
          conversation_id: string;
          generation: string;
        }>(
          `SELECT message.id, message.conversation_id, draft_window.generation::text
           FROM messages AS message
           JOIN conversation_draft_windows AS draft_window
             ON draft_window.conversation_id = message.conversation_id
            AND draft_window.latest_inbound_message_id = message.id
           WHERE message.id = $1 AND message.direction = 'inbound'
             AND draft_window.status = 'open'
           FOR UPDATE OF draft_window`,
          [payload.inboundMessageId],
        );
        const anchor = legacyAnchor.rows[0];
        if (anchor === undefined) {
          await client.query("COMMIT");
          transactionOpen = false;
          return "stale";
        }
        inboundMessageId = anchor.id;
        conversationId = anchor.conversation_id;
        generation = Number(anchor.generation);
      } else {
        conversationId = payload.conversationId;
        generation = payload.generation;
      }

      const windowResult = await client.query<{
        generation: string;
        status: "open" | "generating" | "closed";
        due_at: Date;
        latest_inbound_message_id: string;
      }>(
        `SELECT generation::text, status, due_at, latest_inbound_message_id
         FROM conversation_draft_windows
         WHERE conversation_id = $1
         FOR UPDATE`,
        [conversationId],
      );
      const window = windowResult.rows[0];
      // C-2: a worker killed mid-generation leaves its window in `generating`,
      // and the reclaimed job (attempts > 1) must resume it instead of exiting
      // "stale" with the customer unanswered. The proof that this job owns the
      // `generating` window is the exact generation: one job exists per
      // conversation + generation (unique effect key) and only that job ever
      // claims it. A window `generating` for another generation belongs to
      // another job and stays "stale", as does a first attempt. Legacy payloads
      // carry no generation of their own, so they cannot prove ownership.
      const resumeAbandonedClaim =
        !("inboundMessageId" in payload) &&
        job.attempts > 1 &&
        window !== undefined &&
        Number(window.generation) === generation &&
        window.status === "generating";
      if (
        window === undefined ||
        Number(window.generation) !== generation ||
        (window.status !== "open" && !resumeAbandonedClaim)
      ) {
        await client.query("COMMIT");
        transactionOpen = false;
        return "stale";
      }
      inboundMessageId = window.latest_inbound_message_id;
      if (replacementAttempt) {
        const attempt = await client.query<{ status: string; generation: string }>(
          `SELECT status, generation::text FROM knowledge_replacement_attempts
           WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3`,
          [conversationId, inboundMessageId, replacementKnowledgeVersion],
        );
        if (
          attempt.rows[0]?.status !== "scheduled" ||
          Number(attempt.rows[0]?.generation) !== generation
        ) {
          await client.query("COMMIT");
          transactionOpen = false;
          return "stale";
        }
      }
      const claim = await claimDraftWindow(
        client,
        conversationId,
        generation,
        new Date(),
        { resumeAbandonedClaim },
      );
      if (claim === "stale") {
        await client.query("COMMIT");
        transactionOpen = false;
        return "stale";
      }
      if (claim === "not_due") {
        await client.query("COMMIT");
        transactionOpen = false;
        throw new DeferredJobError(window.due_at);
      }

      generationClaimed = true;
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `shadow-review:${conversationId}:${generation}`,
      ]);

      const existing = await client.query<ShadowReviewRow>(
        `SELECT id FROM shadow_reviews
         WHERE inbound_message_id = $1 AND knowledge_version = $2`,
        [inboundMessageId, knowledgeVersion],
      );
      const existingReview = existing.rows[0];
      if (existingReview !== undefined) {
        await completeDraftWindow(client, conversationId, generation);
        await client.query("COMMIT");
        transactionOpen = false;
        generationClaimed = false;
        return receiptFor(existingReview.id);
      }

      const inboundMessage = await client.query<ConversationRow>(
        `SELECT id, conversation_id, provider, channel, body, raw_payload, occurred_at, created_at
         FROM messages
         WHERE id = $1 AND direction = 'inbound'
         FOR SHARE`,
        [inboundMessageId],
      );
      const targetMessage = inboundMessage.rows[0];
      if (targetMessage === undefined) {
        throw new Error("Inbound message not found for shadow review");
      }
      if (targetMessage.conversation_id !== conversationId) {
        throw new Error("Draft window anchor does not match its conversation");
      }
      // Meta livrează butonul generic de pornire ca text obișnuit. Nu este o
      // întrebare neclară și nu trebuie să blocheze următorul mesaj real.
      if (
        targetMessage.provider === "meta" &&
        isConversationEntryMessage(targetMessage.body ?? "")
      ) {
        await completeDraftWindow(client, conversationId, generation);
        await client.query("COMMIT");
        transactionOpen = false;
        generationClaimed = false;
        return "entry_message_ignored";
      }
      if (
        targetMessage.provider === "meta" &&
        isMetaCommentEntry(targetMessage.raw_payload) &&
        isCommentNoise(targetMessage.body ?? "")
      ) {
        await completeDraftWindow(client, conversationId, generation);
        await client.query("COMMIT");
        transactionOpen = false;
        generationClaimed = false;
        return "comment_ignored";
      }

      const history = await client.query<MessageRow>(
        `WITH target AS (
           SELECT occurred_at,created_at,id,provider,channel FROM messages WHERE id=$2
         ), history AS (
           SELECT id,direction,body,occurred_at,created_at
           FROM messages
           WHERE conversation_id=$1 AND direction IN ('inbound','outbound')
             AND (occurred_at,created_at,id) <= (SELECT occurred_at,created_at,id FROM target)
           UNION ALL
           SELECT reply.id,'outbound',COALESCE(reply.approved_body,reply.body),reply.sent_at,reply.sent_at
           FROM outbound_replies AS reply
           WHERE reply.conversation_id=$1 AND reply.status='sent' AND reply.sent_at IS NOT NULL
             AND reply.channel=(SELECT channel FROM target)
             AND reply.sent_at <= (SELECT occurred_at FROM target)
             AND NOT EXISTS (
               SELECT 1 FROM messages AS echo
               WHERE echo.conversation_id=reply.conversation_id AND echo.direction='outbound'
                 AND echo.provider=(SELECT provider FROM target)
                 AND echo.channel=(SELECT channel FROM target)
                 AND (echo.provider_message_id=reply.provider_message_id
                   OR echo.raw_payload->>'ownOutboundReplyId'=reply.id::text
                   OR (echo.body=COALESCE(reply.approved_body,reply.body)
                     AND abs(extract(epoch FROM (echo.occurred_at-reply.sent_at))) <= 15))
                 AND (echo.occurred_at,echo.created_at,echo.id) <= (SELECT occurred_at,created_at,id FROM target)
             )
         ) SELECT * FROM history ORDER BY occurred_at,created_at,id`,
        [conversationId, targetMessage.id],
      );
      let adId: string | undefined;
      let adSearchHint: string | undefined;
      let adSourceMessageId: string | undefined;
      let adSourceObservedAt: Date | undefined;
      let adWasOnCurrentMessage = false;
      const commentEntry = isMetaCommentEntry(targetMessage.raw_payload);
      const commentPostId = commentPostIdFor(targetMessage.raw_payload);
      if (targetMessage.provider === "meta") {
        // Reclama vine pe primul mesaj; mesajele următoare din aceeași conversație nu o mai poartă.
        adId = metaAdIdFor(targetMessage.raw_payload);
        adSearchHint = adSearchHintFor(targetMessage.raw_payload);
        if (adId !== undefined) {
          adSourceMessageId = targetMessage.id;
          adSourceObservedAt = targetMessage.occurred_at;
          adWasOnCurrentMessage = true;
        }
        if (adId === undefined || adSearchHint === undefined) {
          const referral = await client.query<{
            id: string;
            occurred_at: Date;
            ad_id: string | null;
            ad_title: string | null;
          }>(
            `SELECT id, occurred_at,
                    raw_payload->'referral'->>'ad_id' AS ad_id,
                    raw_payload->'referral'->'ads_context_data'->>'ad_title' AS ad_title
             FROM messages
             WHERE conversation_id = $1 AND provider = 'meta'
               AND raw_payload->'referral'->>'ad_id' IS NOT NULL
               AND occurred_at <= $2
             ORDER BY occurred_at DESC LIMIT 1`,
            [conversationId, targetMessage.occurred_at],
          );
          const referralRow = referral.rows[0];
          adId ??= referralRow?.ad_id ?? undefined;
          adSearchHint ??= referralRow?.ad_title ?? undefined;
          if (referralRow?.ad_id !== null && referralRow?.ad_id !== undefined) {
            adSourceMessageId ??= referralRow.id;
            adSourceObservedAt ??= referralRow.occurred_at;
          }
        }
      }
      await client.query("COMMIT");
      transactionOpen = false;
      client.release();
      clientReleased = true;

      let metaPostContext: MetaPostContext | undefined;
      if (commentPostId !== undefined && options.postContextReader !== undefined) {
        try {
          metaPostContext = await options.postContextReader(commentPostId);
          adSearchHint ??= metaPostContext.title || undefined;
        } catch {
          metaPostContext = undefined;
        }
      }

      const providerContactIdEarly =
        targetMessage.provider === "meta"
          ? providerContactIdFor(targetMessage.raw_payload)
          : undefined;
      let customerProfileName: string | undefined;
      if (providerContactIdEarly !== undefined) {
        const cached = await pool.query<{ display_name: string | null }>(
          `SELECT contact.display_name
             FROM conversations AS conversation
             JOIN contacts AS contact ON contact.id = conversation.contact_id
            WHERE conversation.id = $1`,
          [conversationId],
        );
        customerProfileName = cached.rows[0]?.display_name?.trim() || undefined;
        if (customerProfileName === undefined && options.profileNameReader !== undefined) {
          try {
            customerProfileName = await options.profileNameReader(
              providerContactIdEarly,
              metaProfileChannelFor(targetMessage.raw_payload),
            );
            if (customerProfileName !== undefined) {
              await pool.query(
                `UPDATE contacts
                    SET display_name = $2, updated_at = now()
                  WHERE id = (SELECT contact_id FROM conversations WHERE id = $1)
                    AND (display_name IS NULL OR btrim(display_name) = '')`,
                [conversationId, customerProfileName],
              );
            }
          } catch {
            customerProfileName = undefined;
          }
        }
      }
      let pageRows: MessageRow[] = [];
      // Reclama a răspuns deja automat după mesajul clientului: nu facem o ciornă dublă.
      let answeredByPage = false;
      if (!commentEntry && providerContactIdEarly !== undefined && options.pageMessages !== undefined) {
        try {
          const known = new Set(
            history.rows
              .filter((row) => row.direction === "outbound")
              .map((row) => (row.body ?? "").trim()),
          );
          const pageAll = await options.pageMessages(providerContactIdEarly);
          answeredByPage = isPageReplyAfter(pageAll, targetMessage.occurred_at);
          pageRows = pageAll
            .filter(
              (message) =>
                message.occurredAt.getTime() <= targetMessage.occurred_at.getTime() &&
                typeof message.text === "string" &&
                message.text.trim().length > 0 &&
                !META_SYSTEM_NOTE.test(message.text) &&
                !known.has(message.text.trim()),
            )
            .map((message) => ({
              id: message.id,
              direction: "outbound" as const,
              body: message.text ?? "",
              occurred_at: message.occurredAt,
              created_at: message.occurredAt,
            }));
        } catch {
          pageRows = [];
        }
      }
      const closeForPageReply = async (): Promise<void> => {
        const closeClient = await pool.connect();
        try {
          await closeClient.query("BEGIN");
          await closeDraftWindow(closeClient, conversationId, generation);
          if (
            targetMessage.provider === "meta" &&
            options.sellerEngine !== "v4" &&
            options.replyMode !== undefined &&
            options.replyMode !== "shadow" &&
            !replacementAttempt
          ) {
            await scheduleFollowUps(
              (text, values) => closeClient.query(text, values),
              inboundMessageId,
              targetMessage.occurred_at,
            );
          }
          await closeClient.query("COMMIT");
        } catch (error) {
          await closeClient.query("ROLLBACK");
          throw error;
        } finally {
          closeClient.release();
        }
      };
      if (answeredByPage && options.sellerEngine !== "v4") {
        await closeForPageReply();
        generationClaimed = false;
        return "stale";
      }
      const passiveOrderCaptureAllowed = options.sellerEngine === "v4";
      let suppressOutbound = options.sellerEngine === "v4" && answeredByPage;
      if (options.sellerEngine === "v4" && salesStateStore !== undefined) {
        const currentSalesState = await salesStateStore.get(conversationId);
        suppressOutbound ||= currentSalesState?.owner !== "ai";
      }
      const timelineRows = [...history.rows, ...pageRows].sort(
        (left, right) => left.occurred_at.getTime() - right.occurred_at.getTime(),
      );
      let adPage: ProductPageContext | undefined;
      if (options.productPageReader !== undefined) {
        const landingUrl = metaPostContext?.landingUrl ?? timelineRows
          .filter((message) => message.direction === "outbound")
          .map((message) => productPageUrlFromText(message.body ?? ""))
          .find((url) => url !== undefined);
        if (landingUrl !== undefined) {
          try {
            adPage = await options.productPageReader(landingUrl);
          } catch {
            adPage = undefined;
          }
        }
      }
      const rawMessages: ConversationMessage[] = timelineRows
        .map((message) => ({
          role: message.direction === "inbound" ? "customer" : "assistant",
          text: message.body ?? "",
        }));
      let knownCustomerFields;
      if (
        customerProfileName !== undefined &&
        hasRepeatPurchaseIntent(rawMessages)
      ) {
        try {
          knownCustomerFields = await loadUniquePriorCustomerFields(
            pool,
            customerProfileName,
            conversationId,
          );
        } catch {
          // O problemă la căutarea istoricului nu blochează conversația și nu
          // permite ghicirea datelor: vânzătorul cere câmpurile ca până acum.
          knownCustomerFields = undefined;
        }
      }
      const latestInboundText =
        [...rawMessages].reverse().find((message) => message.role === "customer")?.text ?? "";
      const messages: ConversationMessage[] = rawMessages.map((message) => ({
        role: message.role,
        text: redactPii(message.text),
      }));
      const providerContactId =
        targetMessage.provider === "sendpulse" || targetMessage.provider === "meta"
          ? providerContactIdFor(targetMessage.raw_payload)
          : undefined;
      if (targetMessage.provider !== "meta" && providerContactId !== undefined && sendPulseHistoryClient !== undefined) {
        try {
          adId = await sendPulseHistoryClient.getReferral(providerContactId);
        } catch {
          adId = undefined;
        }
      }
      const runtimeContext = resolveRuntimeContext(
        rawMessages,
        runtimeKnowledge,
        adId === undefined ? {} : { adId },
      );
      const providedOrderFields = detectProvidedOrderFields(rawMessages);
      const facts = deriveConversationState({
        messages,
        knownOrder: {
          ...runtimeContext.knownOrder,
          ...providedOrderFields,
        },
        contradictorySource: runtimeContext.contradictorySource,
      });
      const context = buildSellerContext({
        facts,
        entryOffers: [],
        catalogOffers: runtimeContext.catalogOffers,
        rules: [
          ...universalRules,
          ...(runtimeKnowledge.playbook === undefined
            ? []
            : [{ sourceId: PLAYBOOK_SOURCE_ID, text: runtimeKnowledge.playbook }]),
          ...runtimeContext.rules,
        ],
        priorOrders: [],
        allowedSkus: runtimeContext.allowedSkus,
        variantLabels: runtimeContext.variantLabels,
        priceList: runtimeContext.priceList,
        ...(runtimeContext.productDescription === undefined
          ? {}
          : { productDescription: runtimeContext.productDescription }),
      });
      let acceptedV3Stage: SellerV3Stage | undefined;
      let acceptedV3OrderFields:
        | { productSku: string | null; quantity: number | null; acceptedOfferTotal: number | null }
        | undefined;
      let v4Result: SellerV4JobResult | undefined;
      let decision: SellerDecision;
      if (options.sellerEngine === "v4") {
        if (sellerV4Job === undefined) {
          throw new Error("SELLER_ENGINE=v4 requires a SellerV4 job");
        }
        catalog ??= buildCatalog(runtimeKnowledge);
        const route = adId === undefined
          ? undefined
          : runtimeKnowledge.adRoutes.find((candidate) => candidate.adId === adId);
        let groundedHistoricalSku: string | undefined;
        if (
          route === undefined &&
          adId === undefined &&
          typeof runtimeContext.knownOrder.productSku !== "string"
        ) {
          const historical = await pool.query<{ sku: string; source_id: string }>(
            `SELECT fact->>'value' AS sku, fact->>'sourceId' AS source_id
             FROM shadow_reviews AS review
             CROSS JOIN LATERAL jsonb_array_elements(
               COALESCE(review.decision->'factsUsed', '[]'::jsonb)
             ) AS fact
             WHERE review.conversation_id=$1
               AND fact->>'kind'='sku'
               AND btrim(fact->>'value')<>''
               AND btrim(fact->>'sourceId')<>''
             ORDER BY review.created_at DESC
             LIMIT 1`,
            [conversationId],
          );
          const candidate = historical.rows[0];
          const approvedSourceIds = new Set([
            ...runtimeKnowledge.products.map((product) => product.sourceId),
            ...runtimeKnowledge.offers.map((offer) => offer.sourceId),
          ]);
          if (
            candidate !== undefined &&
            approvedSourceIds.has(candidate.source_id) &&
            runtimeKnowledge.products.some((product) => product.sku === candidate.sku)
          ) {
            groundedHistoricalSku = candidate.sku;
          }
        }
        const historicalProduct = route === undefined
          ? buildHistoricalProductHint(
              runtimeContext,
              runtimeKnowledge,
              groundedHistoricalSku,
            )
          : undefined;
        // Clientul trimite des captura reclamei și abia apoi întrebarea („Faceți livrare?”).
        // Dacă mesajul curent nu are atașament, modelul vede ultima imagine din același șir
        // de mesaje ale clientului (de după ultimul răspuns al paginii).
        let attachmentRawPayload: unknown = targetMessage.raw_payload;
        if (classifyMetaAttachmentPayload(targetMessage.raw_payload).kind === "none") {
          const burstIds: string[] = [];
          const targetIndex = timelineRows.findIndex((row) => row.id === targetMessage.id);
          for (let index = targetIndex - 1; index >= 0; index -= 1) {
            const row = timelineRows[index];
            if (row === undefined || row.direction !== "inbound") break;
            burstIds.push(row.id);
          }
          if (targetIndex > 0 && burstIds.length > 0) {
            const earlier = await client.query<{ raw_payload: unknown }>(
              `SELECT raw_payload FROM messages
               WHERE conversation_id = $1 AND direction = 'inbound' AND id = ANY($2::uuid[])
               ORDER BY occurred_at DESC, created_at DESC, id DESC`,
              [conversationId, burstIds],
            );
            const image = earlier.rows.find(
              (row) => classifyMetaAttachmentPayload(row.raw_payload).kind === "image",
            );
            if (image !== undefined) attachmentRawPayload = image.raw_payload;
          }
        }
        const stageBeforeDecision = await pool.query<{ sales_stage: SellerV3Stage | null }>(
          "SELECT sales_stage FROM conversations WHERE id=$1",
          [conversationId],
        );
        const previousStageBeforeDecision = stageBeforeDecision.rows[0]?.sales_stage ?? null;
        const newOrderCycle =
          isTerminalSalesStage(previousStageBeforeDecision) &&
          isNewOrderCompletion(previousStageBeforeDecision, "order_complete", latestInboundText);
        const normalizedLatestInbound = latestInboundText
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/gu, "")
          .toLocaleLowerCase("ro-MD");
        const reusePreviousOrderContext = newOrderCycle &&
          /(?:din\s+nou|inca\s+(?:o|una|un|\d+)|еще\s+раз|заказать\s+еще\s+раз)/iu
            .test(normalizedLatestInbound);
        v4Result = await sellerV4Job({
          conversationId,
          inboundMessageId,
          rawPayload: attachmentRawPayload,
          messages: rawMessages,
          ...(customerProfileName === undefined ? {} : { profileName: customerProfileName }),
          ...(knownCustomerFields === undefined ? {} : { knownCustomerFields }),
          ...(runtimeContext.usagePolicy === undefined
            ? {}
            : { usagePolicy: runtimeContext.usagePolicy }),
          ...(adPage === undefined ? {} : { adPage }),
          ...(route === undefined
            ? {}
            : {
                offerSnapshotCandidate: offerSnapshotCandidateFromAdProduct({
                  conversationId,
                  adProduct: {
                    productName: route.productName,
                    skus: route.allowedSkus,
                    shades: route.shades,
                    offers: route.offers,
                    ...(route.extraPrices === undefined ? {} : { extraPrices: route.extraPrices }),
                    ...(route.bundles === undefined ? {} : { bundles: route.bundles }),
                    sourceId: route.sourceId,
                  },
                  sourceKind: commentEntry ? "comment" : "ad",
                  ...(adSourceMessageId === undefined ? {} : { sourceMessageId: adSourceMessageId }),
                  sourceObservedAt: adSourceObservedAt ?? targetMessage.occurred_at,
                  changeReason: adWasOnCurrentMessage
                    ? "verified_new_offer"
                    : "verified_backfill",
                }),
              }),
          ...(route === undefined
            ? (historicalProduct === undefined ? {} : { adProduct: historicalProduct })
            : {
                adProduct: {
                  productName: route.productName,
                  skus: route.allowedSkus,
                  shades: route.shades,
                  offers: route.offers,
                  ...(route.extraPrices === undefined ? {} : { extraPrices: route.extraPrices }),
                  ...(route.bundles === undefined ? {} : { bundles: route.bundles }),
                  ...(runtimeContext.productDescription === undefined
                    ? {}
                    : { description: runtimeContext.productDescription }),
                  sourceId: route.sourceId,
                },
              }),
          passiveOrderCapture: passiveOrderCaptureAllowed,
          ...(newOrderCycle ? { newOrderCycle: true } : {}),
          ...(reusePreviousOrderContext ? { reusePreviousOrderContext: true } : {}),
        });
        acceptedV3Stage = v4Result.acceptedStage;
        if (
          (acceptedV3Stage !== undefined || v4Result.salesState.confirmedByCustomer) &&
          !v4Result.stale
        ) {
          acceptedV3OrderFields = {
            productSku: v4Result.salesState.productSku,
            quantity: v4Result.salesState.quantity,
            acceptedOfferTotal: v4Result.salesState.acceptedOfferTotal,
          };
        }
        decision = v4Result.decision;
        context.sourceIds = [...new Set([
          ...context.sourceIds,
          ...decision.sourceIds,
          ...v4Result.v4Decision.evidenceSourceIds,
          ...(v4Result.productContext.sourceId === null ? [] : [v4Result.productContext.sourceId]),
        ])];
      } else if (options.sellerV3 !== undefined) {
        catalog ??= buildCatalog(runtimeKnowledge);
        const route =
          adId === undefined ? undefined : runtimeKnowledge.adRoutes.find((candidate) => candidate.adId === adId);
        const mustHandOff = hardHandoffReason(latestInboundText)
          ?? commentContextFailureReason(commentEntry, metaPostContext, adPage);
        const v3Input: SellerV3Input = {
          messages: messages.map((message, index) => ({
            role: message.role === "customer" ? "client" : "pagina",
            text: message.text,
            ...(timelineRows[index]?.occurred_at instanceof Date
              ? { at: chisinauStamp(timelineRows[index]!.occurred_at) }
              : {}),
          })),
          playbook: runtimeKnowledge.playbook ?? "",
          catalog,
          knowledgeSources: buildProductKnowledgeSources(runtimeKnowledge),
          ...(commentEntry ? { commentEntry: true } : {}),
          ...(adPage === undefined ? {} : { adPage }),
          ...(route === undefined
            ? (adSearchHint === undefined ? {} : { adSearchHint })
            : {
                adProduct: {
                  productName: route.productName,
                  skus: route.allowedSkus,
                  shades: route.shades,
                  offers: route.offers,
                  ...(route.extraPrices === undefined ? {} : { extraPrices: route.extraPrices }),
                  ...(route.bundles === undefined ? {} : { bundles: route.bundles }),
                  ...(runtimeContext.productDescription === undefined
                    ? {}
                    : { description: runtimeContext.productDescription }),
                  sourceId: route.sourceId,
                },
              }),
          ...(mustHandOff === undefined ? {} : { mustHandOff }),
          ...(customerProfileName === undefined ? {} : { customerProfileName }),
        };
        const v3Result = await decideSellerV3(options.sellerV3, v3Input);
        if (v3Result.issues.length === 0) {
          acceptedV3Stage = v3Result.decision.understanding.stage;
          acceptedV3OrderFields = {
            productSku: v3Result.decision.understanding.productSku,
            quantity: v3Result.decision.understanding.quantity,
            acceptedOfferTotal: v3Result.decision.understanding.acceptedOfferTotal ?? null,
          };
        }
        decision = toSellerDecision(v3Result, v3Input, modelName, promptVersion);
        context.sourceIds = [...new Set([...context.sourceIds, ...decision.sourceIds, ...decision.factsUsed.map((fact) => fact.sourceId)])];
      } else {
        decision = await generateSellerDecision({
          context,
          client: modelClient,
          modelName,
          promptVersion,
        });
      }

      if (!commentEntry && providerContactIdEarly !== undefined && options.pageMessages !== undefined) {
        let answeredByPageAfterModel = false;
        try {
          const pageAll = await options.pageMessages(providerContactIdEarly);
          answeredByPageAfterModel = isPageReplyAfter(pageAll, targetMessage.occurred_at);
        } catch {
          // A page history outage keeps the existing conservative local behavior.
        }
        if (answeredByPageAfterModel) {
          if (options.sellerEngine !== "v4") {
            await closeForPageReply();
            generationClaimed = false;
            return "stale";
          }
          answeredByPage = true;
          suppressOutbound = true;
          decision = { ...decision, sendable: false };
          if (v4Result !== undefined) {
            v4Result = { ...v4Result, decision };
          }
        }
      }

      client = await pool.connect();
      clientReleased = false;
      await client.query("BEGIN");
      transactionOpen = true;
      const finalPublishedVersion = await readRuntimeKnowledgeVersion(client);
      if (finalPublishedVersion === "") {
        await reopenDraftWindowForRetry(client, conversationId, generation);
        await client.query("COMMIT");
        transactionOpen = false;
        generationClaimed = false;
        throw new DeferredJobError(new Date(Date.now() + 30_000));
      }
      if (
        finalPublishedVersion !== knowledgeVersion ||
        (replacementAttempt && replacementKnowledgeVersion !== finalPublishedVersion)
      ) {
        await scheduleKnowledgeReplacementAttempt(client, {
          conversationId,
          inboundMessageId,
          knowledgeVersion: finalPublishedVersion,
          now: new Date(),
        });
        await client.query("COMMIT");
        transactionOpen = false;
        generationClaimed = false;
        return "stale";
      }
      const currentGeneration = await isCurrentGeneratingDraftWindow(
        client,
        conversationId,
        generation,
        { passiveOrderCapture: passiveOrderCaptureAllowed },
      );
      if (!currentGeneration) {
        await client.query("COMMIT");
        transactionOpen = false;
        return "stale";
      }

      if (v4Result !== undefined && !v4Result.stale) {
        const currentSalesState = await salesStateStore.get(conversationId, client);
        if (currentSalesState?.lastInboundMessageId !== inboundMessageId) {
          v4Result = {
            ...v4Result,
            v4Decision: {
              ...v4Result.v4Decision,
              action: "none",
              replyText: "",
              intent: "ownership_lost_before_send",
              handoffReason: null,
            },
            decision: {
              ...v4Result.decision,
              action: "reply",
              replyText: "",
              sendable: false,
              validatorResult: "not_called_safety_handoff",
            },
            stale: true,
          };
          decision = v4Result.decision;
          acceptedV3Stage = undefined;
          acceptedV3OrderFields = undefined;
        } else if (currentSalesState.owner !== "ai") {
          suppressOutbound = true;
          decision = { ...decision, sendable: false };
          v4Result = { ...v4Result, decision };
        }
      }

      let previousSalesStage: SellerV3Stage | null = null;
      let effectivePersistedStage: SellerV3Stage | undefined;
      if (acceptedV3Stage !== undefined) {
        const currentStage = await client.query<{ sales_stage: SellerV3Stage | null }>(
          "SELECT sales_stage FROM conversations WHERE id=$1 FOR UPDATE",
          [conversationId],
        );
        const conversationStage = currentStage.rows[0];
        if (conversationStage === undefined) {
          throw new Error("Conversation not found while persisting sales stage");
        }
        previousSalesStage = conversationStage.sales_stage;
        effectivePersistedStage =
          isTerminalSalesStage(previousSalesStage) &&
          !isNewSalesRequest(previousSalesStage, latestInboundText)
            ? previousSalesStage
            : acceptedV3Stage;
      }

      const approvalLive =
        options.replyMode !== undefined && options.replyMode !== "shadow";
      let pendingAiOrder: PendingAiOrderDraft | undefined;
      const deterministicV4Order =
        v4Result?.salesState.confirmedByCustomer === true &&
        v4Result.v4Decision.orderPatch.confirmedByCustomer === true;
      const acceptedLegacyOrder =
        v4Result === undefined &&
        isNewOrderCompletion(previousSalesStage, acceptedV3Stage, latestInboundText) &&
        decision.action === "confirm_order";
      if (
        approvalLive &&
        targetMessage.provider === "meta" &&
        (deterministicV4Order || acceptedLegacyOrder) &&
        acceptedV3OrderFields !== undefined &&
        (decision.action === "confirm_order" || deterministicV4Order)
      ) {
        const orderResult = buildAiOrderDraft(
          {
            inboundMessageId,
            conversationId,
            messages: rawMessages,
            productSku: acceptedV3OrderFields.productSku,
            quantity: acceptedV3OrderFields.quantity,
            acceptedOfferTotal: acceptedV3OrderFields.acceptedOfferTotal,
            ...(v4Result === undefined ? {} : { salesState: v4Result.salesState }),
            ...(v4Result?.offerSnapshot === undefined
              ? {}
              : { offerSnapshot: v4Result.offerSnapshot }),
            ...(adId === undefined ? {} : { adId }),
            offerAccepted: true,
            createdAt: targetMessage.occurred_at,
            ...(customerProfileName === undefined ? {} : { profileName: customerProfileName }),
          },
          runtimeKnowledge,
        );
        if (orderResult.valid) {
          pendingAiOrder = orderResult.draft;
        } else {
          decision = {
            ...decision,
            action: "handoff",
            sendable: false,
            handoffReason: escalationReasonForAction("confirm_order"),
            replyText: "Comanda necesită verificarea unui operator.",
            validationIssues: [
              ...decision.validationIssues,
              { code: "ai_order_draft_invalid", detail: orderResult.reasons.join(",") },
            ],
            validatorResult: "rejected",
          };
        }
      }

      const safeReviewDecision = safeDecision(decision, context.sourceIds);
      const persistedDecision = v4Result === undefined
        ? safeReviewDecision
        : {
            ...safeReviewDecision,
            understanding: {
              productSku: v4Result.salesState.productSku,
              quantity: v4Result.salesState.quantity,
              acceptedOfferTotal: v4Result.salesState.acceptedOfferTotal,
              stage: v4Result.v4Decision.stage,
            },
          };
      const safetyDecision = decision.action === "handoff"
        ? { action: "handoff", handoffReason: decision.handoffReason }
        : evaluateSafety(facts);
      const orderDraft = {
        status: facts.missingOrderFields.length === 0 ? "complete" : "incomplete",
        knownFields: facts.knownOrder,
        missingFields: facts.missingOrderFields,
        proposedAction: decision.action,
      };

      const inserted = await client.query<ShadowReviewRow>(
        `INSERT INTO shadow_reviews
           (conversation_id, inbound_message_id, model, prompt_version,
            proposed_reply, decision, source_ids, safety_decision, order_draft,
            input_tokens, output_tokens, total_tokens, hard_failure, knowledge_version)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb,
                 $10, $11, $12, $13, $14)
         ON CONFLICT (inbound_message_id, knowledge_version) DO NOTHING
         RETURNING id`,
        [
          conversationId,
          inboundMessageId,
          modelName,
          promptVersion,
          redactPii(decision.replyText),
          JSON.stringify(persistedDecision),
          JSON.stringify(context.sourceIds),
          JSON.stringify(safetyDecision),
          JSON.stringify(orderDraft),
          decision.tokenUsage.inputTokens,
          decision.tokenUsage.outputTokens,
          decision.tokenUsage.totalTokens,
          decision.validatorResult === "rejected",
          knowledgeVersion,
        ],
      );
      const reviewId = inserted.rows[0]?.id;
      if (reviewId === undefined) {
        const replay = await client.query<ShadowReviewRow>(
          `SELECT id FROM shadow_reviews
           WHERE inbound_message_id = $1 AND knowledge_version = $2`,
          [inboundMessageId, knowledgeVersion],
        );
        const replayedReview = replay.rows[0];
        if (replayedReview === undefined) {
          throw new Error("Shadow review insert returned no review");
        }
        await completeDraftWindow(client, conversationId, generation);
        await client.query("COMMIT");
        transactionOpen = false;
        return receiptFor(replayedReview.id);
      }

      if (pendingAiOrder !== undefined) {
        const orderId = await persistPendingAiOrder(client, pendingAiOrder);
        if (options.replyMode === "live" && options.autoRegisterOrders === true) {
          await queueAutomaticAiOrderRegistration(client, orderId);
        }
      }

      if (effectivePersistedStage !== undefined) {
        await client.query(
          `UPDATE conversations
           SET sales_stage=$2,
               sales_stage_source_message_id=$3,
               sales_stage_updated_at=clock_timestamp(),
               updated_at=now()
           WHERE id=$1`,
          [conversationId, effectivePersistedStage, inboundMessageId],
        );
        if (effectivePersistedStage !== previousSalesStage) {
          await client.query(
            `INSERT INTO conversation_sales_stage_events
               (conversation_id, sales_stage, source_inbound_message_id)
             VALUES ($1, $2, $3)`,
            [conversationId, effectivePersistedStage, inboundMessageId],
          );
        }
      }

      await client.query(
        `INSERT INTO model_usage
           (model, input_tokens, cached_input_tokens, output_tokens, effect_key)
         VALUES ($1, $2, 0, $3, $4)`,
        [
          modelName,
          decision.tokenUsage.inputTokens,
          decision.tokenUsage.outputTokens,
          `shadow-review:${inboundMessageId}`,
        ],
      );

      if (
        !suppressOutbound &&
        approvalLive &&
        (decision.action === "handoff" ||
          (decision.action === "confirm_order" && pendingAiOrder === undefined))
      ) {
        const handoffReason = decision.action === "confirm_order"
          ? escalationReasonForAction(decision.action)
          : decision.handoffReason;
        const handoff = operatorHandoffMappingForReason(handoffReason);
        const orderWriteSwitch = await client.query<{ enabled: boolean }>(
          "SELECT enabled FROM runtime_switches WHERE key='AI_INREGISTREAZA_COMENZI'",
        );
        await client.query(
          `UPDATE conversations
           SET state = 'NEEDS_OPERATOR',
               escalation_reason_code = $2,
               escalation_requested_at = now(),
               human_takeover_at = NULL,
               manual_pause_until = NULL,
               updated_at = now()
           WHERE id = $1 AND state = 'AI_ACTIVE'`,
          [
            conversationId,
            escalationReasonForAction(decision.action),
          ],
        );
        await recordOperatorHandoff(client, {
          conversationId,
          sourceInboundMessageId: inboundMessageId,
          reasonCode: handoff.reasonCode,
          recommendedActionCode: handoff.recommendedActionCode,
          safeFlags: safeHandoffFlags(
            handoff.reasonCode,
            decision.language,
            orderWriteSwitch.rows[0]?.enabled ?? false,
          ),
        });
      }

      if (
        (approvalLive || replacementAttempt) &&
        !suppressOutbound &&
        shouldPrepareApprovalReply(decision) &&
        providerContactId !== undefined &&
        !answeredByPage
      ) {
        await client.query(
          `UPDATE outbound_replies
           SET status = 'suppressed', last_error_code = 'superseded_by_newer_draft', updated_at = now()
           WHERE conversation_id = $1 AND status = 'pending' AND effect_key LIKE 'shadow-review-reply:%'`,
          [conversationId],
        );
        const reply = await client.query<{ id: string }>(
          `INSERT INTO outbound_replies
             (conversation_id, recipient_id, body, channel, effect_key, knowledge_version)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (effect_key) DO UPDATE SET effect_key = EXCLUDED.effect_key
           RETURNING id`,
          [
            conversationId,
            providerContactId,
            redactPii(decision.replyText),
            targetMessage.channel,
            `shadow-review-reply:${reviewId}`,
            knowledgeVersion,
          ],
        );
        const replyId = reply.rows[0]?.id;
        if (replyId === undefined) throw new Error("Outbound reply insert returned no id");
        if (options.replyMode === "live" && !replacementAttempt) {
          await client.query(
            `INSERT INTO jobs (job_type, payload, effect_key, next_attempt_at)
             VALUES ('SEND_REPLY', $1::jsonb, $2, now())
             ON CONFLICT (effect_key) DO NOTHING`,
            [JSON.stringify({ replyId }), `send-reply:${replyId}`],
          );
        }
      }

      if (
        approvalLive &&
        options.sellerEngine !== "v4" &&
        !replacementAttempt &&
        targetMessage.provider === "meta" &&
        decision.action !== "handoff" &&
        providerContactId !== undefined &&
        effectivePersistedStage !== undefined &&
        isFollowUpEligibleStage(effectivePersistedStage)
      ) {
        await scheduleFollowUps(
          (text, values) => client.query(text, values),
          inboundMessageId,
          targetMessage.occurred_at,
        );
      }

      if (replacementAttempt) {
        const completedAttempt = await client.query(
          `UPDATE knowledge_replacement_attempts
           SET status='completed', completed_at=now(), updated_at=now()
           WHERE conversation_id=$1 AND inbound_message_id=$2 AND knowledge_version=$3
             AND generation=$4 AND status='scheduled'`,
          [conversationId, inboundMessageId, replacementKnowledgeVersion, generation],
        );
        if (completedAttempt.rowCount !== 1) {
          throw new Error("Replacement attempt could not be completed with its review");
        }
      }

      await completeDraftWindow(client, conversationId, generation);
      await client.query("COMMIT");
      transactionOpen = false;
      generationClaimed = false;
      return receiptFor(reviewId);
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
        transactionOpen = false;
      }
      if (generationClaimed) {
        if (!clientReleased) {
          client.release();
          clientReleased = true;
        }
        const recoveryClient = await pool.connect();
        try {
          await recoveryClient.query("BEGIN");
          await reopenDraftWindowForRetry(
            recoveryClient,
            conversationId,
            generation,
          );
          await recoveryClient.query("COMMIT");
        } catch (recoveryError) {
          await recoveryClient.query("ROLLBACK");
          throw new AggregateError(
            [error, recoveryError],
            "Shadow generation failed and retry recovery also failed",
          );
        } finally {
          recoveryClient.release();
        }
      }
      throw error;
    } finally {
      if (!clientReleased) client.release();
    }
  };
}
