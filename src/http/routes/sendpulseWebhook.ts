import { timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";

import { mapSendPulseEvent } from "../../channels/sendpulse/mapEvent.js";
import { parseSendPulseEvent } from "../../channels/sendpulse/schemas.js";
import type { InboundEvent, OutboundObservation } from "../../domain/types.js";

export type SendPulseWebhookDependencies = {
  endpointToken: string;
  allowedBotIds: ReadonlySet<string>;
  ingestEvent(input: InboundEvent): Promise<"accepted" | "duplicate">;
  observeOutbound(input: OutboundObservation): Promise<"own" | "manual">;
  auditRejected(reason: string, payload: unknown): Promise<void>;
};

function tokenMatches(received: string, expected: string): boolean {
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

export function registerSendPulseWebhook(
  app: FastifyInstance,
  deps: SendPulseWebhookDependencies,
): void {
  app.post<{ Params: { endpointToken: string } }>(
    "/webhooks/sendpulse/:endpointToken",
    async (request, reply) => {
      if (!tokenMatches(request.params.endpointToken, deps.endpointToken)) {
        return reply.code(404).send({ status: "not_found" });
      }

      let parsedEvents: ReturnType<typeof parseSendPulseEvent>[];
      try {
        // Validate the complete batch before processing any event. Each mapped
        // event retains only its own raw payload, never another contact's data.
        const payloads = Array.isArray(request.body) && request.body.length > 0
          ? request.body.map((event: unknown) => [event])
          : [request.body];
        parsedEvents = payloads.map(parseSendPulseEvent);
      } catch {
        await deps.auditRejected("malformed_payload", request.body);
        return reply.code(400).send({ status: "malformed_payload" });
      }

      if (parsedEvents.some((parsed) => !deps.allowedBotIds.has(parsed.botId))) {
        await deps.auditRejected("unknown_bot", request.body);
        return reply.code(403).send({ status: "unknown_bot" });
      }

      const results: Array<"accepted" | "duplicate" | "own" | "manual"> = [];
      let accepted = false;
      for (const parsed of parsedEvents) {
        // The global incoming event is canonical for a flow-button click;
        // the subsequent comment_entry action must not ingest it twice.
        if (parsed.sourceTitle === "comment_entry") {
          results.push("duplicate");
          continue;
        }

        const mapped = mapSendPulseEvent(parsed);
        if ("kind" in mapped) {
          results.push(await deps.observeOutbound(mapped));
          accepted = true;
          continue;
        }
        const result = await deps.ingestEvent(mapped);
        results.push(result);
        accepted ||= result === "accepted";
      }

      return reply.code(accepted ? 202 : 200).send(
        results.length === 1
          ? { status: results[0] }
          : { status: accepted ? "accepted" : "duplicate", events: results.length },
      );
    },
  );
}
