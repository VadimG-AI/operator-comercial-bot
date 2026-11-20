import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const pool = createPool(
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller",
);

type ProvenanceInput = {
  source?: string;
  channel?: string;
  createdByType?: string;
  createdById?: string | null;
  occurredAt?: Date | null;
  page?: string | null;
};

async function insertOrder(input: ProvenanceInput = {}): Promise<{
  id: string;
  source: string;
  channel: string;
  created_by_type: string;
  created_by_id: string | null;
  occurred_at: Date;
}> {
  const source = input.source ?? "provenance-test";
  const channel = input.channel ?? "integration-test";
  const createdByType = input.createdByType ?? "system";
  const createdById = input.createdById ?? null;
  const occurredAt =
    input.occurredAt === undefined
      ? new Date("2026-10-30T12:00:00.000Z")
      : input.occurredAt;
  const result = await pool.query<{
    id: string;
    source: string;
    channel: string;
    created_by_type: string;
    created_by_id: string | null;
    occurred_at: Date;
  }>(
    `INSERT INTO orders
       (source, source_order_id, status, channel, created_by_type,
        created_by_id, occurred_at, page)
     VALUES ($1, $2, 'draft', $3, $4, $5, $6, $7)
     RETURNING id, source, channel, created_by_type, created_by_id, occurred_at`,
    [
      source,
      `provenance-order-${randomUUID()}`,
      channel,
      createdByType,
      createdById,
      occurredAt,
      input.page ?? null,
    ],
  );
  return result.rows[0]!;
}

beforeAll(async () => {
  await runMigrations(pool);
});

afterAll(async () => {
  await pool.end();
});

describe("order provenance constraints", () => {
  test("requires source, channel, creator type, and occurrence time", async () => {
    const columns = await pool.query<{
      column_name: string;
      is_nullable: string;
    }>(
      `SELECT column_name, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'orders'
         AND column_name = ANY($1::text[])
       ORDER BY column_name`,
      [["source", "channel", "created_by_type", "created_by_id", "occurred_at", "page"]],
    );

    expect(columns.rows).toEqual([
      { column_name: "channel", is_nullable: "NO" },
      { column_name: "created_by_id", is_nullable: "YES" },
      { column_name: "created_by_type", is_nullable: "NO" },
      { column_name: "occurred_at", is_nullable: "NO" },
      { column_name: "page", is_nullable: "YES" },
      { column_name: "source", is_nullable: "NO" },
    ]);

    const validTypes: Array<{ type: string; id: string | null }> = [
      { type: "operator", id: `operator:${randomUUID()}` },
      { type: "ai", id: `ai:${randomUUID()}` },
      { type: "import", id: null },
      { type: "system", id: null },
      { type: "legacy", id: null },
    ];

    for (const creator of validTypes) {
      const row = await insertOrder({
        source: `source-${creator.type}`,
        channel: `channel-${creator.type}`,
        createdByType: creator.type,
        createdById: creator.id,
      });
      expect(row.created_by_type).toBe(creator.type);
      expect(row.created_by_id).toBe(creator.id);
      expect(row.occurred_at.toISOString()).toBe("2026-10-30T12:00:00.000Z");
    }
  });

  test.each([
    ["blank source", { source: "   " }, "23514"],
    ["blank channel", { channel: "   " }, "23514"],
    ["invalid creator type", { createdByType: "provider" }, "23514"],
    ["operator without id", { createdByType: "operator", createdById: null }, "23514"],
    ["operator with blank id", { createdByType: "operator", createdById: "   " }, "23514"],
    ["AI without id", { createdByType: "ai", createdById: null }, "23514"],
    ["blank page", { page: "   " }, "23514"],
    ["missing occurrence time", { occurredAt: null }, "23502"],
  ])("rejects %s", async (_label, overrides, code) => {
    await expect(insertOrder(overrides)).rejects.toMatchObject({ code });
  });

  test("backfills legacy channel, creator, and occurrence time", async () => {
    const client = await pool.connect();
    const schemaName = `order_provenance_${randomUUID().replaceAll("-", "")}`;
    const legacyOrderId = randomUUID();
    const createdAt = new Date("2024-02-03T04:05:06.000Z");

    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schemaName}`);
      await client.query(`SET LOCAL search_path TO ${schemaName}, public`);
      await client.query(`
        CREATE TABLE orders (
          id uuid PRIMARY KEY,
          source text NOT NULL,
          source_order_id text,
          created_at timestamptz NOT NULL,
          total_amount numeric(12, 2) NOT NULL DEFAULT 0,
          page text
        )
      `);
      await client.query(`
        CREATE TABLE order_lines (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          order_id uuid NOT NULL REFERENCES orders(id),
          quantity integer NOT NULL,
          unit_price numeric(12, 2) NOT NULL
        )
      `);
      await client.query(
        `INSERT INTO orders (id, source, source_order_id, created_at, total_amount)
         VALUES ($1, 'legacy-source', 'legacy-order', $2, 999)`,
        [legacyOrderId, createdAt],
      );
      await client.query(
        `INSERT INTO order_lines (order_id, quantity, unit_price)
         VALUES ($1, 2, 12.34)`,
        [legacyOrderId],
      );

      const migration = await readFile(
        resolve(process.cwd(), "db", "migrations", "013_order_provenance.sql"),
        "utf8",
      );
      await client.query(migration);

      const backfilled = await client.query<{
        source: string;
        channel: string;
        created_by_type: string;
        created_by_id: string | null;
        occurred_at: Date;
        created_at: Date;
        total_amount: string;
      }>(
        `SELECT source, channel, created_by_type, created_by_id,
                occurred_at, created_at, total_amount::text
         FROM orders WHERE id = $1`,
        [legacyOrderId],
      );
      expect(backfilled.rows).toEqual([
        {
          source: "legacy-source",
          channel: "legacy-source",
          created_by_type: "legacy",
          created_by_id: null,
          occurred_at: createdAt,
          created_at: createdAt,
          total_amount: "999.00",
        },
      ]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
