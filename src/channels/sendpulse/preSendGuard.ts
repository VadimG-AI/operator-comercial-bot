import type {
  SendPulseConversationReader,
  SendPulseHistoryMessage,
} from "./historyClient.js";
import { asksGenericProductClarification } from "../../ai/commercialContext.js";

export type ReplyContextAnchor = {
  providerMessageId?: string;
  text: string;
  occurredAt: Date;
};

export type PreSendBlockReason =
  | "context_history_unavailable"
  | "context_anchor_missing"
  | "context_changed"
  | "context_answered_by_page"
  | "context_has_attachments"
  | "context_commercial_unverified"
  | "context_redundant_clarification"
  | "context_window_expired";

type PreSendReply = {
  recipientId: string;
  text?: string;
  contextAnchor?: ReplyContextAnchor;
  contextSourceIds?: readonly string[];
  // O revenire după tăcerea clientului: mesajele paginii de după ancoră sunt așteptate.
  followUp?: boolean;
  // Atașamentele clientului de la ancoră (și din aceeași secundă) sunt numai imagini,
  // pe care modelul le-a văzut; audio/video/fișierele rămân blocate.
  contextAttachmentsImageOnly?: boolean;
};

type PreSendResult =
  | { allowed: true }
  | { allowed: false; reason: PreSendBlockReason };

type MatchedMessage = {
  message: SendPulseHistoryMessage;
  index: number;
};

const ANCHOR_TIME_TOLERANCE_MS = 5_000;
const CONTEXT_WINDOW_MS = 24 * 60 * 60 * 1_000;

function validAnchor(anchor: unknown): anchor is ReplyContextAnchor {
  if (typeof anchor !== "object" || anchor === null || Array.isArray(anchor)) {
    return false;
  }
  const candidate = anchor as Record<string, unknown>;
  return (
    typeof candidate.text === "string" &&
    candidate.text.trim().length > 0 &&
    candidate.occurredAt instanceof Date &&
    Number.isFinite(candidate.occurredAt.getTime()) &&
    (candidate.providerMessageId === undefined ||
      (typeof candidate.providerMessageId === "string" &&
        candidate.providerMessageId.trim().length > 0))
  );
}

function validHistoryMessage(value: unknown): value is SendPulseHistoryMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const message = value as Record<string, unknown>;
  return (
    typeof message.id === "string" &&
    message.id.trim().length > 0 &&
    (message.providerMessageId === undefined ||
      typeof message.providerMessageId === "string") &&
    (message.text === undefined || typeof message.text === "string") &&
    message.occurredAt instanceof Date &&
    Number.isFinite(message.occurredAt.getTime()) &&
    (message.direction === "inbound" || message.direction === "outbound") &&
    typeof message.hasAttachments === "boolean"
  );
}

function timeMatches(message: SendPulseHistoryMessage, occurredAt: Date): boolean {
  return (
    Math.abs(message.occurredAt.getTime() - occurredAt.getTime()) <=
    ANCHOR_TIME_TOLERANCE_MS
  );
}

function findAnchor(
  messages: SendPulseHistoryMessage[],
  anchor: ReplyContextAnchor,
): MatchedMessage | undefined {
  const inbound = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.direction === "inbound");

  if (anchor.providerMessageId !== undefined) {
    const idMatches = inbound.filter(
      ({ message }) =>
        message.providerMessageId === anchor.providerMessageId &&
        timeMatches(message, anchor.occurredAt),
    );
    if (idMatches.length === 1) return idMatches[0];
  }

  const textMatches = inbound.filter(
    ({ message }) =>
      message.text === anchor.text && timeMatches(message, anchor.occurredAt),
  );
  return textMatches.length === 1 ? textMatches[0] : undefined;
}

const PLAYBOOK_SOURCE_ID = "seller-playbook-v2";
// Regula 23 din playbook-ul aprobat: 1 bucată — livrare 40 lei, de la 2 bucăți gratuit.
const PLAYBOOK_DELIVERY_FEE_LEI = 40;
const MONEY_AMOUNT = /(\d+(?:[.,]\d+)?)\s*(?:lei|mdl|лей|леев|лея)/giu;

// Un răspuns general despre livrare/plată, fără prețul vreunui produs, se sprijină
// pe playbook-ul aprobat de proprietar; singura sumă permisă e taxa de livrare.
function playbookDeliveryOnly(reply: PreSendReply): boolean {
  if (!Array.isArray(reply.contextSourceIds) || !reply.contextSourceIds.includes(PLAYBOOK_SOURCE_ID)) {
    return false;
  }
  if (typeof reply.text !== "string") return false;
  const amounts = [...reply.text.matchAll(MONEY_AMOUNT)].map((match) =>
    Number((match[1] ?? "").replace(",", ".")),
  );
  return amounts.every((amount) => amount === PLAYBOOK_DELIVERY_FEE_LEI);
}

function block(reason: PreSendBlockReason): PreSendResult {
  return { allowed: false, reason };
}

function trustedLandingSource(sourceId: string): boolean {
  if (!sourceId.startsWith("landing:")) return false;
  const location = sourceId.slice("landing:".length);
  const host = location.split("/", 1)[0]?.toLowerCase() ?? "";
  return host === "skin-look.com" || host.endsWith(".skin-look.com") || host.endsWith(".vercel.app");
}

export function createPreSendGuard(
  reader: SendPulseConversationReader,
  now: () => Date = () => new Date(),
  approvedCommercialSourceIds: readonly string[] = [],
  agentDecides = false,
): (reply: PreSendReply) => Promise<PreSendResult> {
  const approvedSources = new Set(approvedCommercialSourceIds);
  return async (reply) => {
    if (
      typeof reply?.recipientId !== "string" ||
      !validAnchor(reply.contextAnchor)
    ) {
      return block("context_anchor_missing");
    }
    if (reply.recipientId.trim().length === 0) {
      return block("context_history_unavailable");
    }

    let snapshot;
    try {
      snapshot = await reader.getConversationHistory(reply.recipientId);
    } catch {
      return block("context_history_unavailable");
    }
    if (
      snapshot === undefined ||
      snapshot === null ||
      snapshot.complete !== true ||
      !Array.isArray(snapshot.messages) ||
      !snapshot.messages.every(validHistoryMessage)
    ) {
      return block("context_history_unavailable");
    }

    const anchor = findAnchor(snapshot.messages, reply.contextAnchor);
    if (anchor === undefined) return block("context_anchor_missing");

    const actualAnchorTime = anchor.message.occurredAt.getTime();
    const imagesSeenAtAnchor = reply.contextAttachmentsImageOnly === true;
    if (!agentDecides && snapshot.messages.some((message, index) =>
      message.hasAttachments &&
      (message.occurredAt.getTime() > actualAnchorTime ||
        (!imagesSeenAtAnchor &&
          message.occurredAt.getTime() === actualAnchorTime &&
          index <= anchor.index))
    )) {
      return block("context_has_attachments");
    }

    const newer = snapshot.messages.filter(
      (message, index) =>
        index !== anchor.index &&
        (index < anchor.index || message.occurredAt.getTime() > actualAnchorTime),
    );
    if (newer.some((message) => message.direction === "inbound")) {
      return block("context_changed");
    }
    // Pagina a răspuns deja (de obicei șablonul reclamei); răspunsul nostru ar fi dublu.
    if (newer.length > 0 && reply.followUp !== true) {
      return block("context_answered_by_page");
    }

    const age = now().getTime() - actualAnchorTime;
    if (age >= CONTEXT_WINDOW_MS || age < -ANCHOR_TIME_TOLERANCE_MS) {
      return block("context_window_expired");
    }

    if (reply.followUp === true) {
      // Revenirea nu spune prețuri, deci nu are nevoie de o ofertă verificată.
      return typeof reply.text === "string" && reply.text.trim().length > 0 && !/\d+\s*(?:lei|mdl|лей)/iu.test(reply.text)
        ? { allowed: true }
        : block("context_commercial_unverified");
    }
    if (!agentDecides &&
      (!Array.isArray(reply.contextSourceIds) ||
        !reply.contextSourceIds.some(
          (sourceId) => approvedSources.has(sourceId) || trustedLandingSource(sourceId),
        )) &&
      !playbookDeliveryOnly(reply)
    ) {
      return block("context_commercial_unverified");
    }
    if (typeof reply.text !== "string" || reply.text.trim().length === 0) {
      return block("context_commercial_unverified");
    }
    if (!agentDecides && asksGenericProductClarification(reply.text)) {
      return block("context_redundant_clarification");
    }

    return { allowed: true };
  };
}
