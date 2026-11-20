import argon2 from "argon2";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { createOwnerAuthenticator } from "../../src/dashboard/auth.js";
import { createDashboardViews } from "../../src/dashboard/viewModels.js";
import { buildApp } from "../../src/http/app.js";
import { publishRuntimeKnowledgeVersion } from "../../src/control/knowledgeVersionGuard.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const currentVersion = "a".repeat(64);

beforeAll(async () => runMigrations(pool));
afterAll(async () => pool.end());

describe("dashboard application wiring", () => {
  test("suppresses a stale pending reply before returning dashboard views", async () => {
    await pool.query(
      "TRUNCATE TABLE audit_log, jobs, outbound_replies, messages, conversations, contacts CASCADE",
    );
    await publishRuntimeKnowledgeVersion(pool, currentVersion);
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name, phone) VALUES ('Client sigur', '+37369123456') RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contact.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, occurred_at, channel)
       VALUES ($1, 'inbound', 'sendpulse', $2, 'Întrebare client', now(), 'legacy')`,
      [conversation.rows[0]!.id, `dashboard-${crypto.randomUUID()}`],
    );
    const stale = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, effect_key, knowledge_version, channel)
       VALUES ($1, 'contact-1', 'TEXT VECHI PRIVAT', $2, $3, 'legacy') RETURNING id`,
      [conversation.rows[0]!.id, `stale-${crypto.randomUUID()}`, "f".repeat(64)],
    );
    const fresh = await pool.query<{ id: string }>(
      `INSERT INTO outbound_replies
         (conversation_id, recipient_id, body, effect_key, knowledge_version, channel)
       VALUES ($1, 'contact-1', 'Text proaspăt', $2, $3, 'legacy') RETURNING id`,
      [conversation.rows[0]!.id, `fresh-${crypto.randomUUID()}`, currentVersion],
    );
    const views = createDashboardViews(pool, {
      providerStatus: async () => "test",
      openAiCost: async () => "0 USD",
      sendPulseUtilization: async () => "0%",
      backupAge: async () => "test",
    });

    const pending = await views.listPendingReplyViews();

    expect(pending.map((row) => row.id)).toEqual([fresh.rows[0]!.id]);
    const staleState = await pool.query<{ status: string; last_error_code: string }>(
      "SELECT status, last_error_code FROM outbound_replies WHERE id=$1",
      [stale.rows[0]!.id],
    );
    expect(staleState.rows[0]).toEqual({ status: "suppressed", last_error_code: "knowledge_changed" });
    const replacement = await pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM jobs WHERE job_type='GENERATE_SHADOW_REVIEW'",
    );
    expect(replacement.rows[0]?.count).toBe(1);
  });

  test("returns only privacy-safe operational handoff context", async () => {
    await pool.query(
      "TRUNCATE TABLE audit_log, jobs, outbound_replies, messages, conversations, contacts CASCADE",
    );
    const latestMessage = `Mesaj sigur: ${"context operational ".repeat(24)}`;
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name, phone) VALUES ('Ana Popescu', '+37369123456') RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contact.rows[0]!.id],
    );
    await pool.query(
      `UPDATE conversations SET state='NEEDS_OPERATOR', escalation_reason_code='medical',
         escalation_requested_at=now() WHERE id=$1`,
      [conversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, occurred_at, channel)
       VALUES ($1, 'inbound', 'meta', $2, 'Întrebare anterioară', '2026-11-10T09:00:00Z', 'instagram')`,
      [conversation.rows[0]!.id, `handoff-old-${crypto.randomUUID()}`],
    );
    const inbound = await pool.query<{ id: string }>(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, raw_payload, occurred_at, channel)
       VALUES ($1, 'inbound', 'meta', $2, $3, $4::jsonb, '2026-11-10T10:00:00Z', 'instagram')
       RETURNING id`,
      [
        conversation.rows[0]!.id,
        `handoff-latest-${crypto.randomUUID()}`,
        latestMessage,
        JSON.stringify({
          token: "TOKEN_PRIVATE_8B3D",
          address: "str. Stefan cel Mare 10, Chișinău",
          sku: "SD40985",
          raw_payload: "RAW_PROVIDER_PAYLOAD_PRIVATE",
          model_reasoning: "MODEL_REASONING_PRIVATE",
        }),
      ],
    );
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, occurred_at, channel)
       VALUES ($1, 'outbound', 'meta', $2, 'Răspuns automat', '2026-11-10T11:00:00Z', 'instagram')`,
      [conversation.rows[0]!.id, `handoff-out-${crypto.randomUUID()}`],
    );
    await pool.query(
      `INSERT INTO conversation_sales_state
         (conversation_id, product_sku, product_name, quantity, accepted_offer_total,
          customer_name, phone, delivery_address, delivery_method, is_transnistria)
       VALUES ($1, 'SD40985', 'Produs aprobat', 3, 560.5,
          'Nume privat din stare', '+37369123456', 'str. Stefan cel Mare 10, Chișinău', 'curier', true)`,
      [conversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO operator_handoffs
         (conversation_id, source_inbound_message_id, reason_code,
          recommended_action_code, safe_flags)
       VALUES ($1, $2, 'medical', 'review_sensitive_question', $3::jsonb)`,
      [
        conversation.rows[0]!.id,
        inbound.rows[0]!.id,
        JSON.stringify({ language: "RO" }),
      ],
    );
    const views = createDashboardViews(pool, {
      providerStatus: async () => "test",
      openAiCost: async () => "0 USD",
      sendPulseUtilization: async () => "0%",
      backupAge: async () => "test",
    });

    const handoffs = await views.listOperatorHandoffViews();

    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({
      id: expect.any(String),
      conversationId: conversation.rows[0]!.id,
      conversationReference: conversation.rows[0]!.id.slice(0, 8),
      reasonLabel: "Întrebare sensibilă",
      recommendedActionLabel: "Verifică întrebarea sensibilă",
      status: "Deschisă",
      createdAt: expect.any(Date),
      customer: "Ana Popescu",
      productName: "Produs aprobat",
      acceptedOfferTotal: 560.5,
      quantity: 3,
      deliverySummary: "curier · Transnistria",
    });
    expect(typeof handoffs[0]!.acceptedOfferTotal).toBe("number");
    expect(handoffs[0]!.latestInboundText).toHaveLength(280);
    expect(handoffs[0]!.latestInboundText).toMatch(/^Mesaj sigur:/);
    expect(handoffs[0]!.latestInboundText.endsWith("…")).toBe(true);
    expect(handoffs[0]!.latestInboundText).not.toContain("Întrebare anterioară");
    expect(handoffs[0]!.latestInboundText).not.toContain("Răspuns automat");
    expect(Object.keys(handoffs[0]!).sort()).toEqual([
      "conversationId",
      "conversationReference",
      "createdAt",
      "customer",
      "deliverySummary",
      "id",
      "latestInboundText",
      "productName",
      "acceptedOfferTotal",
      "quantity",
      "reasonLabel",
      "recommendedActionLabel",
      "status",
    ].sort());
    const viewJson = JSON.stringify(handoffs);
    for (const privateValue of [
      "+37369123456",
      "str. Stefan cel Mare 10",
      "SKU SD40985",
      "SD40985",
      "RAW_PROVIDER_PAYLOAD_PRIVATE",
      "TOKEN_PRIVATE_8B3D",
      "MODEL_REASONING_PRIVATE",
      "Nume privat din stare",
    ]) {
      expect(viewJson).not.toContain(privateValue);
    }
    for (const privateKey of ["phone", "address", "sku", "rawPayload", "raw_payload", "token", "reasoning"]) {
      expect(Object.keys(handoffs[0]!).join(" ")).not.toContain(privateKey);
    }
  });

  test("uses placeholders when handoff context is unknown", async () => {
    await pool.query(
      "TRUNCATE TABLE audit_log, jobs, outbound_replies, messages, conversations, contacts CASCADE",
    );
    const contact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name, phone) VALUES (NULL, NULL) RETURNING id",
    );
    const conversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [contact.rows[0]!.id],
    );
    await pool.query(
      `UPDATE conversations SET state='NEEDS_OPERATOR', escalation_reason_code='medical',
         escalation_requested_at=now() WHERE id=$1`,
      [conversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO operator_handoffs
         (conversation_id, reason_code, recommended_action_code, safe_flags)
       VALUES ($1, 'medical', 'review_sensitive_question', '{}'::jsonb)`,
      [conversation.rows[0]!.id],
    );
    const views = createDashboardViews(pool, {
      providerStatus: async () => "test",
      openAiCost: async () => "0 USD",
      sendPulseUtilization: async () => "0%",
      backupAge: async () => "test",
    });

    const handoffs = await views.listOperatorHandoffViews();

    expect(handoffs).toHaveLength(1);
    expect(handoffs[0]).toMatchObject({
      customer: "—",
      latestInboundText: "—",
      productName: "—",
      acceptedOfferTotal: null,
      quantity: null,
      deliverySummary: "—",
    });
  });

  test("projects risky inbound text and free-text delivery as privacy-safe values", async () => {
    await pool.query(
      "TRUNCATE TABLE audit_log, jobs, outbound_replies, messages, conversations, contacts CASCADE",
    );
    const riskyValues = [
      "+37369123456",
      "client.private@example.test",
      "str. Miorita 42, Chișinău",
      "SKU SD40985",
      "TOKEN_PRIVATE_9A5F",
      "MODEL_REASONING_DO_NOT_SERIALIZE",
      "TOKEN_DELIVERY_2C7A",
      "str. Gagarin 10",
    ];
    const riskyText =
      `Telefon ${riskyValues[0]}, email ${riskyValues[1]}, adresa ${riskyValues[2]}, ` +
      `${riskyValues[3]}, token ${riskyValues[4]}, reasoning ${riskyValues[5]}`;
    const freeTextDelivery = `postal; ${riskyValues[6]}; ${riskyValues[7]}`;
    const riskyContact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name) VALUES ('Client test') RETURNING id",
    );
    const riskyConversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [riskyContact.rows[0]!.id],
    );
    await pool.query(
      `UPDATE conversations SET state='NEEDS_OPERATOR', escalation_reason_code='medical',
         escalation_requested_at=now() WHERE id=$1`,
      [riskyConversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, occurred_at, channel)
       VALUES ($1, 'inbound', 'meta', $2, $3, now(), 'instagram')`,
      [riskyConversation.rows[0]!.id, `risky-${crypto.randomUUID()}`, riskyText],
    );
    await pool.query(
      `INSERT INTO conversation_sales_state (conversation_id, delivery_method, is_transnistria)
       VALUES ($1, $2, false)`,
      [riskyConversation.rows[0]!.id, freeTextDelivery],
    );
    await pool.query(
      `INSERT INTO operator_handoffs
         (conversation_id, reason_code, recommended_action_code, safe_flags)
       VALUES ($1, 'medical', 'review_sensitive_question', '{}'::jsonb)`,
      [riskyConversation.rows[0]!.id],
    );

    const safeContact = await pool.query<{ id: string }>(
      "INSERT INTO contacts (display_name) VALUES ('Client sigur') RETURNING id",
    );
    const safeConversation = await pool.query<{ id: string }>(
      "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
      [safeContact.rows[0]!.id],
    );
    await pool.query(
      `UPDATE conversations SET state='NEEDS_OPERATOR', escalation_reason_code='medical',
         escalation_requested_at=now() WHERE id=$1`,
      [safeConversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO messages
         (conversation_id, direction, provider, provider_message_id, body, occurred_at, channel)
       VALUES ($1, 'inbound', 'meta', $2, $3, now(), 'messenger')`,
      [
        safeConversation.rows[0]!.id,
        `safe-${crypto.randomUUID()}`,
        "Text sigur: telefon +37369123456, email client.private@example.test",
      ],
    );
    await pool.query(
      `INSERT INTO conversation_sales_state (conversation_id, delivery_method, is_transnistria)
       VALUES ($1, 'poștă', true)`,
      [safeConversation.rows[0]!.id],
    );
    await pool.query(
      `INSERT INTO operator_handoffs
         (conversation_id, reason_code, recommended_action_code, safe_flags)
       VALUES ($1, 'medical', 'review_sensitive_question', '{}'::jsonb)`,
      [safeConversation.rows[0]!.id],
    );

    const views = createDashboardViews(pool, {
      providerStatus: async () => "test",
      openAiCost: async () => "0 USD",
      sendPulseUtilization: async () => "0%",
      backupAge: async () => "test",
    });
    const handoffs = await views.listOperatorHandoffViews();
    const riskyView = handoffs.find((view) => view.conversationId === riskyConversation.rows[0]!.id);
    const safeView = handoffs.find((view) => view.conversationId === safeConversation.rows[0]!.id);

    expect(riskyView).toMatchObject({
      latestInboundText: "Mesajul conține date sensibile și nu poate fi afișat aici.",
      deliverySummary: "restul Moldovei",
    });
    expect(safeView).toMatchObject({
      latestInboundText:
        "Text sigur: telefon [redacted-phone], email [redacted-email]",
      deliverySummary: "poștă · Transnistria",
    });
    const serialized = JSON.stringify(handoffs);
    for (const privateValue of riskyValues) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(serialized).not.toContain(freeTextDelivery);
  });

  test("protects and serves the owner dashboard after login", async () => {
    const app = buildApp({
      readiness: async () => true,
      dashboard: {
        auth: createOwnerAuthenticator({
          username: "owner",
          passwordHash: await argon2.hash("correct-password"),
        }),
        sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
        sessionSalt: "skin-look-test!!",
        production: false,
        views: {
          buildSystemStatus: vi.fn(async () => ({
            providerStatus: "test",
            queuedJobs: 0,
            openOrders: 0,
            openExceptions: 0,
            openAiCost: "0 USD",
            sendPulseUtilization: "0%",
            backupAge: "test",
            switches: { AI_RASPUNDE: false, AI_INREGISTREAZA_COMENZI: false },
          })),
          listConversationViews: vi.fn(async () => []),
          listPendingReplyViews: vi.fn(async () => [
            {
              id: "reply-1",
              conversationId: "conversation-1",
              customer: "Client test",
              inboundText: "Care este prețul?",
              proposedText: "Prețul confirmat este 499 lei.",
              createdAt: new Date("2026-10-27T08:00:00.000Z"),
              kind: "reply" as const,
            },
          ]),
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
              createdAt: new Date("2026-10-27T08:00:00.000Z"),
            },
          ]),
          listOperatorHandoffViews: vi.fn(async () => [{
            id: "handoff-1",
            conversationId: "conversation-1",
            conversationReference: "conv-1234",
            customer: "Ana Popescu",
            latestInboundText: "Mesaj sigur pentru operator",
            productName: "Produs aprobat",
            acceptedOfferTotal: 560,
            quantity: 3,
            deliverySummary: "curier · restul Moldovei",
            reasonLabel: "Întrebare sensibilă",
            recommendedActionLabel: "Verifică întrebarea sensibilă",
            status: "Deschisă",
            createdAt: new Date("2026-10-27T08:00:00.000Z"),
          }]),
        },
        switches: { getSwitch: vi.fn(), setSwitch: vi.fn() },
        conversations: {
          takeover: vi.fn(),
          resume: vi.fn(),
          approveReply: vi.fn(),
        },
        orderApprovals: { approveOrder: vi.fn(async () => "approved" as const) },
      },
    });

    const unauthenticated = await app.inject({ method: "GET", url: "/" });
    expect(unauthenticated.statusCode).toBe(302);
    expect(unauthenticated.headers.location).toBe("/auth/login");
    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const cookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
    const token = csrf.json<{ csrfToken: string }>().csrfToken;
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { cookie, "x-csrf-token": token },
      payload: { username: "owner", password: "correct-password" },
    });
    const sessionCookie = String(login.headers["set-cookie"]).split(";", 1)[0]!;
    const dashboard = await app.inject({ method: "GET", url: "/", headers: { cookie: sessionCookie } });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.body).toContain("Control AI Skin Look");
    expect(dashboard.body).toContain("Necesită operator");
    expect(dashboard.body).toContain('id="operator-handoffs"');
    const pending = await app.inject({
      method: "GET",
      url: "/api/replies/pending",
      headers: { cookie: sessionCookie },
    });
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject([
      { id: "reply-1", conversationId: "conversation-1" },
    ]);
    const pendingOrders = await app.inject({
      method: "GET",
      url: "/api/orders/pending",
      headers: { cookie: sessionCookie },
    });
    expect(pendingOrders.statusCode).toBe(200);
    expect(pendingOrders.json()).toMatchObject([{ id: "order-1", offerTotal: 560 }]);

    const unauthenticatedHandoffs = await app.inject({
      method: "GET",
      url: "/api/operator-handoffs",
    });
    expect(unauthenticatedHandoffs.statusCode).toBe(401);
    const operatorHandoffs = await app.inject({
      method: "GET",
      url: "/api/operator-handoffs",
      headers: { cookie: sessionCookie },
    });
    expect(operatorHandoffs.statusCode).toBe(200);
    expect(operatorHandoffs.json()).toMatchObject([
      {
        id: "handoff-1",
        conversationId: "conversation-1",
        customer: "Ana Popescu",
        latestInboundText: "Mesaj sigur pentru operator",
        productName: "Produs aprobat",
        acceptedOfferTotal: 560,
        quantity: 3,
        deliverySummary: "curier · restul Moldovei",
        reasonLabel: "Întrebare sensibilă",
        recommendedActionLabel: "Verifică întrebarea sensibilă",
      },
    ]);
    const operatorHandoffsJson = JSON.stringify(operatorHandoffs.json());
    for (const privateValue of ["+37369123456", "str. Stefan cel Mare 10", "SD40985", "RAW_PAYLOAD", "TOKEN_SECRET", "model reasoning"]) {
      expect(operatorHandoffsJson).not.toContain(privateValue);
    }
    await app.close();
  });
});
