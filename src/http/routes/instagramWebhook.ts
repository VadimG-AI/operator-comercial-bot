import { createHmac, timingSafeEqual } from "node:crypto";

import type { FastifyInstance } from "fastify";

import {
  mapInstagramWebhook,
  type InstagramWebhookOptions,
} from "../../channels/instagram/webhook.js";
import type { InboundEvent, OutboundObservation } from "../../domain/types.js";

export type InstagramWebhookDependencies = InstagramWebhookOptions & {
  appSecret: string;
  verifyToken: string;
  ingestEvent(input: InboundEvent): Promise<"accepted" | "duplicate">;
  observeOutboundMessage(input: OutboundObservation): Promise<"own" | "manual">;
  auditRejected(reason: string, count: number): Promise<void>;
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
  if (typeof received !== "string") return false;
  const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
  return matches(received, expected);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function registerInstagramWebhook(
  app: FastifyInstance,
  deps: InstagramWebhookDependencies,
): void {
  app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );

    scope.get<{ Querystring: Record<string, string | undefined> }>(
      "/webhooks/instagram",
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

    scope.post("/webhooks/instagram", async (request, reply) => {
      const rawBody = request.body;
      if (
        !Buffer.isBuffer(rawBody) ||
        !signatureMatches(rawBody, request.headers["x-hub-signature-256"], deps.appSecret)
      ) {
        await deps.auditRejected("invalid_signature", 1);
        return reply.code(401).send({ status: "invalid_signature" });
      }

      let payload: unknown;
      let mapped: ReturnType<typeof mapInstagramWebhook>;
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as unknown;
        mapped = mapInstagramWebhook(payload, deps);
      } catch {
        await deps.auditRejected("malformed_payload", 1);
        return reply.code(400).send({ status: "malformed_payload" });
      }

      if (isRecord(payload) && typeof payload.object === "string" && payload.object !== "instagram") {
        await deps.auditRejected("object_mismatch", 1);
      }
      if (mapped.rejectedBusinessEntries > 0) {
        await deps.auditRejected(
          "unexpected_business_account",
          mapped.rejectedBusinessEntries,
        );
      }

      for (const event of mapped.events) {
        if ("kind" in event) {
          await deps.observeOutboundMessage(event);
        } else {
          await deps.ingestEvent(event);
        }
      }
      return reply.code(200).send({ status: "ok", events: mapped.events.length });
    });
  });
}
