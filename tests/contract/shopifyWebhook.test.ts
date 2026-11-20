import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import Fastify from "fastify";
import { describe, expect, test, vi } from "vitest";

import { mapShopifyOrder } from "../../src/channels/shopify/mapOrder.js";
import { verifyShopifyHmac } from "../../src/channels/shopify/verifyHmac.js";
import { registerShopifyWebhook } from "../../src/http/routes/shopifyWebhook.js";

const secret = "test-shopify-secret";
const fixturePath = resolve(
  process.cwd(),
  "fixtures",
  "shopify",
  "orders-create.json",
);

async function fixture(): Promise<Buffer> {
  return readFile(fixturePath);
}

function signature(raw: Buffer): string {
  return createHmac("sha256", secret).update(raw).digest("base64");
}

describe("Shopify orders/create contract", () => {
  test("HMAC uses the untouched raw body", async () => {
    const raw = await fixture();
    expect(verifyShopifyHmac(raw, signature(raw), secret)).toBe(true);
    expect(verifyShopifyHmac(Buffer.from(`${raw.toString()} `), signature(raw), secret)).toBe(false);
    expect(verifyShopifyHmac(raw, "invalid", secret)).toBe(false);
  });

  test("invalid HMAC returns 401 before enqueue", async () => {
    const app = Fastify();
    const enqueue = vi.fn(async () => "accepted" as const);
    registerShopifyWebhook(app, { secret, ingestEvent: enqueue });
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/shopify/orders-create",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": "invalid",
        "x-shopify-webhook-id": "webhook-1",
      },
      payload: await fixture(),
    });
    await app.close();

    expect(response.statusCode).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  test("valid request acknowledges within one second and uses webhook id", async () => {
    const app = Fastify();
    const enqueue = vi.fn(async () => "accepted" as const);
    registerShopifyWebhook(app, { secret, ingestEvent: enqueue });
    const raw = await fixture();
    const started = performance.now();
    const response = await app.inject({
      method: "POST",
      url: "/webhooks/shopify/orders-create",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": signature(raw),
        "x-shopify-webhook-id": "webhook-1",
        "x-shopify-topic": "orders/create",
      },
      payload: raw,
    });
    const elapsed = performance.now() - started;
    await app.close();

    expect(response.statusCode).toBe(202);
    expect(elapsed).toBeLessThan(1_000);
    expect(enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "shopify",
        providerEventId: "webhook-1",
        eventType: "orders/create",
      }),
    );
  });

  test("duplicate webhook receives 200 and enqueue boundary sees stable id", async () => {
    const app = Fastify();
    const seen = new Set<string>();
    const enqueue = vi.fn(async (event: { providerEventId: string }) => {
      if (seen.has(event.providerEventId)) return "duplicate" as const;
      seen.add(event.providerEventId);
      return "accepted" as const;
    });
    registerShopifyWebhook(app, { secret, ingestEvent: enqueue });
    const raw = await fixture();
    const request = {
      method: "POST" as const,
      url: "/webhooks/shopify/orders-create",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": signature(raw),
        "x-shopify-webhook-id": "same-webhook",
      },
      payload: raw,
    };
    const first = await app.inject(request);
    const second = await app.inject(request);
    await app.close();

    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect(enqueue.mock.calls.map(([event]) => event.providerEventId)).toEqual([
      "same-webhook",
      "same-webhook",
    ]);
  });

  test("mapping ignores email and preserves explicit S attribution", async () => {
    const mapped = mapShopifyOrder(JSON.parse((await fixture()).toString("utf8")));

    expect(mapped).toMatchObject({
      externalKey: "shopify:6100000000001",
      source: "shopify",
      customerName: "Client Test",
      phone: "060000000",
      address: "Strada Test 1, ap. 2, Chișinău",
      page: "Skin Look",
      items: [{ sku: "SKU-1", quantity: 2, unitPrice: 249 }],
    });
    expect(JSON.stringify(mapped)).not.toContain("ignored@example.test");
  });
});
