export type ConversationState =
  | "AI_ACTIVE"
  | "PRELUATA_MANUAL"
  | "NEEDS_OPERATOR"
  | "CLOSED";

export type InboundEvent = {
  provider: string;
  providerEventId: string;
  eventType: string;
  occurredAt: Date;
  payload: unknown;
};

export type OutboundObservation = {
  kind: "outbound_observation";
  provider: "sendpulse" | "meta";
  botId: string;
  channel: "instagram" | "messenger";
  providerContactId: string;
  providerMessageId: string;
  text: string;
  observedAt: Date;
  payload: unknown;
};

export type MessageInput = {
  conversationId: string;
  direction: "inbound" | "outbound";
  provider: string;
  channel: string;
  providerMessageId?: string;
  body?: string;
  occurredAt: Date;
  payload?: unknown;
};

export type MessageRecord = MessageInput & {
  id: string;
  createdAt: Date;
};
