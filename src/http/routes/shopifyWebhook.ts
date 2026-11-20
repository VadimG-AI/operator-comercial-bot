import type { FastifyInstance } from "fastify";

import { verifyShopifyHmac } from "../../channels/shopify/verifyHmac.js";
import type { InboundEvent } from "../../domain/types.js";

export interface ShopifyWebhookDependencies {
  secret: string;
  ingestEvent(input: InboundEvent): Promise<"accepted" | "duplicate">;
}

function header(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function registerShopifyWebhook(
  app: FastifyInstance,
  deps: ShopifyWebhookDependencies,
): void {
  app.register(async (scope) => {
    scope.addContentTypeParser(
      "application/json",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    scope.post("/webhooks/shopify/orders-create", async (request, reply) => {
      const rawBody = request.body;
      if (!Buffer.isBuffer(rawBody)) {
        return reply.code(400).send({ status: "raw_body_required" });
      }
      const receivedHmac = header(request.headers["x-shopify-hmac-sha256"]);
      if (
        receivedHmac === undefined ||
        !verifyShopifyHmac(rawBody, receivedHmac, deps.secret)
      ) {
        return reply.code(401).send({ status: "invalid_hmac" });
      }
      const webhookId = header(request.headers["x-shopify-webhook-id"]);
      if (webhookId === undefined || webhookId.length === 0) {
        return reply.code(400).send({ status: "missing_webhook_id" });
      }
      let payload: unknown;
      try {
        payload = JSON.parse(rawBody.toString("utf8")) as unknown;
      } catch {
        return reply.code(400).send({ status: "malformed_payload" });
      }
      const topic = header(request.headers["x-shopify-topic"]) ?? "orders/create";
      const createdAt =
        typeof payload === "object" && payload !== null && "created_at" in payload
          ? new Date(String(payload.created_at))
          : new Date();
      const result = await deps.ingestEvent({
        provider: "shopify",
        providerEventId: webhookId,
        eventType: topic,
        occurredAt: Number.isNaN(createdAt.valueOf()) ? new Date() : createdAt,
        payload,
      });
      return reply
        .code(result === "accepted" ? 202 : 200)
        .send({ status: result });
    });
  });
}
