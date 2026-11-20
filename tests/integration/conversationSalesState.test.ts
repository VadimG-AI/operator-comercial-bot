import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";

import { claimHumanOwnership } from "../../src/conversation/ownership.js";
import { createSalesStateStore } from "../../src/conversation/salesState.js";
import { runMigrations } from "../../src/db/migrate.js";

type QueryResult = { rows: Array<{ 1?: number }>; rowCount: number };

class MigrationPoolDouble {
  readonly applied = new Set<string>([
    "001_initial.sql",
    "002_outbound_replies.sql",
    "003_order_sheet_receipts.sql",
    "004_shopify_reconciliation.sql",
    "005_reply_approvals.sql",
    "006_sendpulse_cleanup.sql",
    "007_metrics_alerts.sql",
    "008_message_retention.sql",
    "009_shadow_reviews.sql",
    "010_data_core_catalog.sql",
    "011_contact_phone_identity.sql",
    "012_order_totals_idempotency.sql",
    "013_order_provenance.sql",
    "014_conversation_escalation.sql",
    "015_customer_tasks_calls.sql",
    "016_customer_task_integrity.sql",
    "017_delivery_events.sql",
    "018_payments.sql",
    "019_payment_match_integrity.sql",
    "020_inventory_movements.sql",
    "021_inventory_integrity.sql",
    "022_legacy_order_fields.sql",
    "023_ai_seller_local_hardening.sql",
    "024_shadow_review_knowledge_versions.sql",
    "025_knowledge_replacement_attempts.sql",
    "026_order_offer_totals.sql",
  ]);
  conversationSalesStateMigrationRuns = 0;
  conversationOfferSnapshotMigrationRuns = 0;

  async connect() {
    return {
      query: async (sql: string, values: unknown[] = []): Promise<QueryResult> => {
        if (sql.includes("SELECT 1 FROM schema_migrations")) {
          const name = String(values[0]);
          return {
            rows: this.applied.has(name) ? [{ 1: 1 }] : [],
            rowCount: this.applied.has(name) ? 1 : 0,
          };
        }

        if (sql.includes("INSERT INTO schema_migrations")) {
          this.applied.add(String(values[0]));
          return { rows: [], rowCount: 1 };
        }

        if (sql.includes("CREATE TABLE IF NOT EXISTS conversation_sales_state")) {
          this.conversationSalesStateMigrationRuns += 1;
        }
        if (sql.includes("CREATE TABLE IF NOT EXISTS conversation_offer_snapshots")) {
          this.conversationOfferSnapshotMigrationRuns += 1;
        }

        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
  }
}

describe("conversation sales state migration", () => {
  it("registers migration 027 once when the migration runner is repeated", async () => {
    const pool = new MigrationPoolDouble();

    await runMigrations(pool as unknown as Pool);
    await runMigrations(pool as unknown as Pool);

    expect(pool.applied.has("027_conversation_sales_state.sql")).toBe(true);
    expect(pool.conversationSalesStateMigrationRuns).toBe(1);
  });

  it("registers migration 028 once when the migration runner is repeated", async () => {
    const pool = new MigrationPoolDouble();

    await runMigrations(pool as unknown as Pool);
    await runMigrations(pool as unknown as Pool);

    expect(pool.applied.has("028_conversation_offer_snapshots.sql")).toBe(true);
    expect(pool.conversationOfferSnapshotMigrationRuns).toBe(1);
  });
});

describe("conversation sales state ownership upsert", () => {
  it("preserves a permanent dashboard takeover after a later unknown outbound", async () => {
    const pool = new OwnershipPoolDouble();
    const store = createSalesStateStore(pool as unknown as Pool);

    await store.claimOwnership(
      "conversation-1",
      claimHumanOwnership("dashboard", null),
    );
    await store.claimOwnership(
      "conversation-1",
      claimHumanOwnership("meta", new Date("2026-11-09T10:00:00.000Z")),
    );

    expect(pool.ownership).toEqual({
      owner: "human",
      ownerSource: "dashboard",
      ownerUntil: null,
    });
  });
});

describe("conversation sales state transaction and CAS APIs", () => {
  it("ensures_a_default_state_idempotently_within_the_callers_transaction", async () => {
    const client = salesStateClientDouble();
    const pool = {
      query: vi.fn(),
      connect: vi.fn(),
    };
    const store = createSalesStateStore(pool as unknown as Pool);

    const first = await store.ensure("conversation-1", client as never);
    const second = await store.ensure("conversation-1", client as never);

    expect(first).toMatchObject({
      conversationId: "conversation-1",
      owner: "ai",
      ownerSource: "system",
      lastInboundMessageId: null,
      version: 1,
    });
    expect(second).toEqual(first);
    expect(client.query.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO conversation_sales_state"))).toHaveLength(2);
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("resolves_an_expired_Meta_lease_and_marks_the_latest_inbound_without_nesting_a_transaction", async () => {
    const currentRow = salesStateDbRow({
      owner: "human",
      owner_source: "meta",
      owner_until: new Date("2026-11-08T09:00:00.000Z"),
      last_inbound_message_id: "inbound-old",
      version: 3,
    });
    const client = salesStateClientDouble(currentRow);
    const pool = { query: vi.fn(), connect: vi.fn(async () => client) };
    const store = createSalesStateStore(pool as unknown as Pool);

    const resolved = await store.resolveInboundOwnership(
      "conversation-1",
      new Date("2026-11-08T10:00:00.000Z"),
      client as never,
      "inbound-new",
    );

    expect(resolved).toMatchObject({
      owner: "ai",
      ownerSource: "system",
      ownerUntil: null,
      lastInboundMessageId: "inbound-new",
      version: 4,
    });
    expect(client.query).not.toHaveBeenCalledWith("BEGIN");
    expect(client.query).not.toHaveBeenCalledWith("COMMIT");
    expect(client.query).not.toHaveBeenCalledWith("ROLLBACK");
    expect(client.release).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it("rejects_a_decision_CAS_when_a_newer_inbound_has_replaced_the_anchor", async () => {
    const currentRow = salesStateDbRow({
      last_inbound_message_id: "inbound-newer",
      version: 6,
      quantity: 3,
      phone: "060000000",
    });
    const client = salesStateClientDouble(currentRow);
    const pool = { query: vi.fn(), connect: vi.fn(async () => client) };
    const store = createSalesStateStore(pool as unknown as Pool);

    const saved = await store.saveDecisionState("conversation-1", {
      expectedVersion: 5,
      lastInboundMessageId: "inbound-old",
      lastDecisionId: "seller-v4:inbound-old",
      orderPatch: { quantity: 1, phone: null },
    });

    expect(saved).toBeUndefined();
    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining("UPDATE conversation_sales_state"), expect.anything());
    expect(pool.connect).toHaveBeenCalledTimes(1);
  });

  it.each([
    { owner: "human", owner_source: "dashboard" },
    { owner: "operator_required", owner_source: "ai" },
  ])("saves_a_passive_decision_without_changing_$owner_ownership", async ({ owner, owner_source }) => {
    const currentRow = salesStateDbRow({
      owner,
      owner_source,
      last_inbound_message_id: "inbound-current",
      version: 3,
    });
    const client = salesStateClientDouble(currentRow);
    const pool = { query: vi.fn(), connect: vi.fn(async () => client) };
    const store = createSalesStateStore(pool as unknown as Pool);

    const saved = await store.saveDecisionState("conversation-1", {
      expectedVersion: 3,
      lastInboundMessageId: "inbound-current",
      lastDecisionId: "seller-v4:inbound-current",
      orderPatch: { quantity: 1 },
      passiveOrderCapture: true,
    }, client as never);

    expect(saved).toMatchObject({
      owner,
      ownerSource: owner_source,
      ownerUntil: null,
      quantity: 1,
      lastInboundMessageId: "inbound-current",
      lastDecisionId: "seller-v4:inbound-current",
      version: 4,
    });
    expect(client.query.mock.calls.filter(([sql]) => String(sql).includes("UPDATE conversation_sales_state")))
      .toHaveLength(1);
  });

  it.each([
    ["version", { version: 4 }, 3, "inbound-current", "seller-v4:inbound-current"],
    ["inbound", { last_inbound_message_id: "inbound-newer" }, 3, "inbound-current", "seller-v4:inbound-current"],
    ["decision id", { last_decision_id: "seller-v4:inbound-current" }, 3, "inbound-current", "seller-v4:inbound-current"],
  ])("keeps_the_passive_decision_CAS_guard_for_a_stale_%s", async (
    _label,
    overrides,
    expectedVersion,
    lastInboundMessageId,
    lastDecisionId,
  ) => {
    const currentRow = salesStateDbRow({
      owner: "human",
      owner_source: "dashboard",
      last_inbound_message_id: "inbound-current",
      version: 3,
      ...overrides,
    });
    const client = salesStateClientDouble(currentRow);
    const pool = { query: vi.fn(), connect: vi.fn(async () => client) };
    const store = createSalesStateStore(pool as unknown as Pool);

    const saved = await store.saveDecisionState("conversation-1", {
      expectedVersion,
      lastInboundMessageId,
      lastDecisionId,
      orderPatch: { quantity: 1 },
      passiveOrderCapture: true,
    }, client as never);

    expect(saved).toBeUndefined();
    expect(client.query.mock.calls.filter(([sql]) => String(sql).includes("UPDATE conversation_sales_state")))
      .toHaveLength(0);
  });

  it("does_not_save_a_decision_for_a_human_owner_without_passive_order_capture", async () => {
    const currentRow = salesStateDbRow({
      owner: "human",
      owner_source: "dashboard",
      last_inbound_message_id: "inbound-current",
      version: 3,
    });
    const client = salesStateClientDouble(currentRow);
    const pool = { query: vi.fn(), connect: vi.fn(async () => client) };
    const store = createSalesStateStore(pool as unknown as Pool);

    const saved = await store.saveDecisionState("conversation-1", {
      expectedVersion: 3,
      lastInboundMessageId: "inbound-current",
      lastDecisionId: "seller-v4:inbound-current",
      orderPatch: { quantity: 1 },
    }, client as never);

    expect(saved).toBeUndefined();
    expect(client.query.mock.calls.filter(([sql]) => String(sql).includes("UPDATE conversation_sales_state")))
      .toHaveLength(0);
  });
});

class OwnershipPoolDouble {
  ownership:
    | { owner: string; ownerSource: string; ownerUntil: Date | null }
    | undefined;

  async query(sql: string, values: unknown[] = []) {
    if (sql.includes("INSERT INTO conversation_sales_state")) {
      if (this.ownership === undefined) {
        this.ownership = {
          owner: String(values[1]),
          ownerSource: String(values[2]),
          ownerUntil: values[3] as Date | null,
        };
      } else if (
        !(
          sql.includes("WHERE") &&
          this.ownership.owner === "human" &&
          this.ownership.ownerSource === "dashboard" &&
          values[1] === "human" &&
          values[2] === "meta"
        )
      ) {
        this.ownership = {
          owner: String(values[1]),
          ownerSource: String(values[2]),
          ownerUntil: values[3] as Date | null,
        };
      }
    }

    return { rows: [], rowCount: 1 };
  }
}

function salesStateDbRow(overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-11-08T10:00:00.000Z");
  return {
    conversation_id: "conversation-1",
    owner: "ai",
    owner_source: "system",
    owner_until: null,
    product_sku: null,
    product_name: null,
    product_source_id: null,
    product_confidence: null,
    quantity: null,
    accepted_offer_total: null,
    customer_name: null,
    phone: null,
    delivery_address: null,
    delivery_method: null,
    is_transnistria: false,
    confirmed_by_customer: false,
    last_inbound_message_id: null,
    last_decision_id: null,
    version: 1,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function salesStateClientDouble(initialRow = salesStateDbRow()) {
  const row = { ...initialRow };
  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    if (sql.includes("SELECT * FROM conversation_sales_state")) {
      return { rows: [{ ...row }], rowCount: 1 };
    }
    if (sql.includes("UPDATE conversation_sales_state")) {
      if (sql.includes("SET owner = $2")) {
        Object.assign(row, {
          owner: values[1] === undefined ? row.owner : values[1],
          owner_source: values[2] === undefined ? row.owner_source : values[2],
          owner_until: values[3] === undefined ? row.owner_until : values[3],
          last_inbound_message_id: values[4] === undefined ? row.last_inbound_message_id : values[4],
          version: Number(row.version) + 1,
        });
      } else {
        Object.assign(row, {
          product_sku: values[2],
          product_name: values[3],
          product_source_id: values[4],
          product_confidence: values[5],
          quantity: values[6],
          accepted_offer_total: values[7],
          customer_name: values[8],
          phone: values[9],
          delivery_address: values[10],
          delivery_method: values[11],
          is_transnistria: values[12],
          confirmed_by_customer: values[13],
          last_inbound_message_id: values[14],
          last_decision_id: values[15],
          version: Number(row.version) + 1,
        });
      }
      return { rows: [{ ...row }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  });
  return { query, release: vi.fn() };
}
