import type { InboundEvent, OutboundObservation } from "../../domain/types.js";
import type { SendPulseEvent } from "./schemas.js";

export function mapSendPulseEvent(
  event: SendPulseEvent,
): InboundEvent | OutboundObservation {
  const normalizedPayload = {
    channel: event.channel,
    direction: event.direction,
    providerContactId: event.providerContactId,
    providerMessageId: event.providerMessageId,
    text: event.text,
    hasAttachments: event.hasAttachments ?? false,
    botId: event.botId,
    pageId: event.pageId,
    ...(event.referral === undefined ? {} : { referral: event.referral }),
    raw: event.raw,
  };

  if (event.direction === "outbound") {
    return {
      kind: "outbound_observation",
      provider: "sendpulse",
      botId: event.botId,
      channel: event.channel,
      providerContactId: event.providerContactId,
      providerMessageId: event.providerMessageId,
      text: event.text,
      observedAt: event.occurredAt,
      payload: normalizedPayload,
    };
  }

  return {
    provider: "sendpulse",
    providerEventId: `${event.botId}:${event.channel}:${event.providerMessageId}`,
    eventType: "message.inbound",
    occurredAt: event.occurredAt,
    payload: normalizedPayload,
  };
}
