import { expect, test, vi } from "vitest";

import { buildApp } from "../../src/http/app.js";

test("pending_orders_are_owner_only_and_approval_requires_csrf", async () => {
  const approveOrder = vi.fn(async () => "approved" as const);
  const app = buildApp({
    readiness: async () => true,
    dashboard: {
      auth: {
        authenticateOwner: async () => ({ ok: true as const, actor: "Owner" }),
      },
      sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
      sessionSalt: "skin-look-test!!",
      production: false,
      views: {
        buildSystemStatus: vi.fn(),
        listConversationViews: vi.fn(),
        listPendingReplyViews: vi.fn(),
        listOperatorHandoffViews: vi.fn(async () => [{
          id: "handoff-1",
          conversationId: "conversation-1",
          conversationReference: "conv-1234",
          customer: "Ana Popescu",
          latestInboundText: "Mesaj sigur pentru operator",
          productName: "Produs aprobat",
          acceptedOfferTotal: 560.5,
          quantity: 3,
          deliverySummary: "curier · restul Moldovei",
          reasonLabel: "Întrebare sensibilă",
          recommendedActionLabel: "Verifică întrebarea sensibilă",
          status: "Deschisă",
          createdAt: new Date("2026-11-06T12:00:00.000Z"),
        }]),
        listPendingOrderViews: vi.fn(async () => [
          {
            id: "order-1",
            customerName: "Ana Popescu",
            phone: "060000000",
            address: "Chișinău, str. Decebal 10",
            productName: "Produs aprobat",
            sku: "SKU-1",
            quantity: 3,
            unitPrice: 186.67,
            offerTotal: 560,
            createdAt: new Date("2026-11-06T12:00:00.000Z"),
          },
        ]),
      },
      switches: { getSwitch: vi.fn(), setSwitch: vi.fn() },
      conversations: { takeover: vi.fn(), resume: vi.fn(), approveReply: vi.fn() },
      orderApprovals: { approveOrder },
    } as never,
  });

  const anonymousCsrf = await app.inject({ method: "GET", url: "/auth/csrf" });
  const anonymousCookie = String(anonymousCsrf.headers["set-cookie"]).split(";", 1)[0]!;
  const anonymousToken = anonymousCsrf.json<{ csrfToken: string }>().csrfToken;
  const anonymousList = await app.inject({ method: "GET", url: "/api/orders/pending" });
  expect(anonymousList.statusCode).toBe(401);
  const anonymousApprove = await app.inject({
    method: "POST",
    url: "/api/orders/order-1/approve",
    headers: { cookie: anonymousCookie, "x-csrf-token": anonymousToken },
  });
  expect(anonymousApprove.statusCode).toBe(401);

  const login = await app.inject({
    method: "POST",
    url: "/auth/login",
    headers: { cookie: anonymousCookie, "x-csrf-token": anonymousToken },
    payload: { username: "owner", password: "correct-password" },
  });
  const sessionCookie = String(login.headers["set-cookie"]).split(";", 1)[0]!;
  const ownerList = await app.inject({
    method: "GET",
    url: "/api/orders/pending",
    headers: { cookie: sessionCookie },
  });
  expect(ownerList.statusCode).toBe(200);
  expect(ownerList.json()).toMatchObject([{ id: "order-1", offerTotal: 560 }]);

  const anonymousHandoffs = await app.inject({ method: "GET", url: "/api/operator-handoffs" });
  expect(anonymousHandoffs.statusCode).toBe(401);
  const ownerHandoffs = await app.inject({
    method: "GET",
    url: "/api/operator-handoffs",
    headers: { cookie: sessionCookie },
  });
  expect(ownerHandoffs.statusCode).toBe(200);
  expect(ownerHandoffs.json()).toMatchObject([{
    id: "handoff-1",
    conversationId: "conversation-1",
    customer: "Ana Popescu",
    latestInboundText: "Mesaj sigur pentru operator",
    productName: "Produs aprobat",
    acceptedOfferTotal: 560.5,
    quantity: 3,
    deliverySummary: "curier · restul Moldovei",
    reasonLabel: "Întrebare sensibilă",
    recommendedActionLabel: "Verifică întrebarea sensibilă",
    status: "Deschisă",
  }]);
  const ownerHandoffsJson = JSON.stringify(ownerHandoffs.json());
  for (const privateValue of ["+37369123456", "str. Stefan cel Mare 10", "SD40985", "RAW_PROVIDER_PAYLOAD", "TOKEN_PRIVATE", "MODEL_REASONING"]) {
    expect(ownerHandoffsJson).not.toContain(privateValue);
  }

  const csrf = await app.inject({
    method: "GET",
    url: "/auth/csrf",
    headers: { cookie: sessionCookie },
  });
  const ownerCookie = csrf.headers["set-cookie"] === undefined
    ? sessionCookie
    : String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
  const ownerToken = csrf.json<{ csrfToken: string }>().csrfToken;
  const missingCsrf = await app.inject({
    method: "POST",
    url: "/api/orders/order-1/approve",
    headers: { cookie: ownerCookie },
  });
  expect(missingCsrf.statusCode).toBe(403);
  const approved = await app.inject({
    method: "POST",
    url: "/api/orders/order-1/approve",
    headers: { cookie: ownerCookie, "x-csrf-token": ownerToken },
  });
  expect(approved.statusCode).toBe(200);
  expect(approved.json()).toEqual({ status: "approved" });
  expect(approveOrder).toHaveBeenCalledWith("order-1", "Owner");
  await app.close();
});
