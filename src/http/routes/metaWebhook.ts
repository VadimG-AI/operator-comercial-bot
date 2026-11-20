import { createHmac, timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";

import { mapMetaWebhook, type MetaWebhookOptions } from "../../channels/meta/webhook.js";
import type { InboundEvent, OutboundObservation } from "../../domain/types.js";

export type MetaWebhookDependencies = MetaWebhookOptions & {
  appSecret: string;
  verifyToken: string;
  ingestEvent(input: InboundEvent): Promise<"accepted" | "duplicate">;
  observeOutbound(input: OutboundObservation): Promise<"own" | "manual">;
  auditRejected(reason: string): Promise<void>;
};

function matches(received: string, expected: string): boolean {
  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

function signatureMatches(rawBody: Buffer, received: unknown, secret: string): boolean {
  if (typeof received !== "string") {
    return false;
  }
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return matches(received, expected);
}

export function registerMetaWebhook(
  app: FastifyInstance,
  deps: MetaWebhookDependencies,
): void {
  app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );

    scope.get<{ Querystring: Record<string, string | undefined> }>(
      "/webhooks/meta",
      async (request, reply) => {
        const mode = request.query["hub.mode"];
        const token = request.query["hub.verify_token"] ?? "";
        const challenge = request.query["hub.challenge"] ?? "";
        if (mode !== "subscribe" || !matches(token, deps.verifyToken)) {
          return reply.code(403).send({ status: "forbidden" });
        }
        return reply.type("text/plain").send(challenge);
      },
    );

    scope.post("/webhooks/meta", async (request, reply) => {
      const rawBody = request.body;
      if (
        !Buffer.isBuffer(rawBody) ||
        !signatureMatches(rawBody, request.headers["x-hub-signature-256"], deps.appSecret)
      ) {
        await deps.auditRejected("invalid_signature");
        return reply.code(401).send({ status: "invalid_signature" });
      }

      let events: ReturnType<typeof mapMetaWebhook>;
      try {
        events = mapMetaWebhook(JSON.parse(rawBody.toString("utf8")) as unknown, deps);
      } catch {
        await deps.auditRejected("malformed_payload");
        return reply.code(400).send({ status: "malformed_payload" });
      }

      for (const event of events) {
        if ("kind" in event) {
          await deps.observeOutbound(event);
        } else {
          await deps.ingestEvent(event);
        }
      }
      return reply.code(200).send({ status: "ok", events: events.length });
    });
  });
}
