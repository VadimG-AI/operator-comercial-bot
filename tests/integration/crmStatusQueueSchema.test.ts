import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { runMigrations } from "../../src/db/migrate.js";
import { createTestDatabase, type TestDatabase } from "../helpers/crmTestDb.js";

let database: TestDatabase;
let pool: Pool;

beforeAll(async () => {
  database = await createTestDatabase("status_schema");
  pool = database.pool;
}, 60_000);

afterAll(async () => {
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
});

async function seedOrder(): Promise<string> {
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO orders (source, source_order_id, status, page, channel, created_by_type, occurred_at, legacy_status)
     VALUES ('crm_skin', $1, 'pre_order', 'Skin Look', 'F', 'legacy', now(), '1. Precomanda')
     RETURNING id`,
    [`seed-${Math.random()}`],
  );
  return inserted.rows[0]!.id;
}

let sequence = 0;
async function insertWrite(orderId: string, overrides: Record<string, unknown> = {}) {
  sequence += 1;
  const values = {
    page: "Skin Look",
    from: "1. Precomanda",
    to: "16. In asteptare",
    actor: "env-owner",
    key: `key-${sequence}-${Math.random()}`,
    status: "pending",
    ...overrides,
  };
  return pool.query(
    `INSERT INTO crm_status_sheet_writes (order_id, page, from_legacy_status, to_legacy_status, actor_id, idempotency_key, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [orderId, values.page, values.from, values.to, values.actor, values.key, values.status],
  );
}

describe("migrarea 032: coada schimbărilor de status", () => {
  test("e înregistrată o singură dată și SQL-ul ei se poate rula din nou fără efect", async () => {
    const registered = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations WHERE name = '032_crm_status_sheet_sync.sql'`,
    );
    expect(registered.rows[0]?.count).toBe(1);

    const sql = await readFile(resolve(process.cwd(), "db", "migrations", "032_crm_status_sheet_sync.sql"), "utf8");
    await pool.query(sql);
    await pool.query(sql);
    await runMigrations(pool);
    const after = await pool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM schema_migrations WHERE name = '032_crm_status_sheet_sync.sql'`,
    );
    expect(after.rows[0]?.count).toBe(1);
  });

  test("tabelul are coloanele din plan", async () => {
    const columns = await pool.query<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_name = 'crm_status_sheet_writes' ORDER BY ordinal_position`,
    );
    expect(columns.rows.map((column) => column.column_name)).toEqual([
      "id",
      "order_id",
      "page",
      "from_legacy_status",
      "to_legacy_status",
      "actor_id",
      "idempotency_key",
      "status",
      "attempts",
      "last_error",
      "created_at",
      "updated_at",
    ]);
    const nullable = columns.rows.filter((column) => column.is_nullable === "YES").map((column) => column.column_name);
    expect(nullable).toEqual(["last_error"]);
  });

  test("starea implicită: `pending`, zero încercări, fără eroare", async () => {
    const orderId = await seedOrder();
    await pool.query(
      `INSERT INTO crm_status_sheet_writes (order_id, page, from_legacy_status, to_legacy_status, actor_id, idempotency_key)
       VALUES ($1, 'Skin Look', '1. Precomanda', '4. Anulat', 'u1', 'k-default')`,
      [orderId],
    );
    const row = (await pool.query(`SELECT status, attempts, last_error FROM crm_status_sheet_writes`)).rows[0];
    expect(row).toEqual({ status: "pending", attempts: 0, last_error: null });
  });

  test("numai cele cinci stări din plan și numai cele două pagini CRM", async () => {
    const orderId = await seedOrder();
    for (const status of ["pending", "writing", "written", "conflict", "needs_operator"]) {
      await pool.query("DELETE FROM crm_status_sheet_writes");
      await expect(insertWrite(orderId, { status }), status).resolves.toBeDefined();
    }
    await pool.query("DELETE FROM crm_status_sheet_writes");
    await expect(insertWrite(orderId, { status: "retry" })).rejects.toThrow(/check/i);
    await expect(insertWrite(orderId, { page: "Altă pagină" })).rejects.toThrow(/check/i);
    await expect(insertWrite(orderId, { page: "Online" })).resolves.toBeDefined();
  });

  test("valorile goale sau doar din spații sunt refuzate", async () => {
    const orderId = await seedOrder();
    await expect(insertWrite(orderId, { from: "  " })).rejects.toThrow(/check/i);
    await expect(insertWrite(orderId, { to: "" })).rejects.toThrow(/check/i);
    await expect(insertWrite(orderId, { actor: " " })).rejects.toThrow(/check/i);
    await expect(insertWrite(orderId, { key: "  " })).rejects.toThrow(/check/i);
  });

  test("cheia de idempotență e unică în tot tabelul", async () => {
    const first = await seedOrder();
    const second = await seedOrder();
    await insertWrite(first, { key: "aceeasi-cheie", status: "written" });
    await expect(insertWrite(second, { key: "aceeasi-cheie" })).rejects.toThrow(/duplicate key|unique/i);
  });

  test("o singură schimbare activă (`pending` sau `writing`) pe comandă; cele încheiate nu se numără", async () => {
    const orderId = await seedOrder();
    await insertWrite(orderId, { status: "pending" });
    await expect(insertWrite(orderId, { status: "pending" })).rejects.toThrow(/duplicate key|unique/i);
    await expect(insertWrite(orderId, { status: "writing" })).rejects.toThrow(/duplicate key|unique/i);

    // O altă comandă are propria schimbare activă.
    const other = await seedOrder();
    await expect(insertWrite(other, { status: "writing" })).resolves.toBeDefined();

    // Rândurile încheiate (scris, conflict, la operator) pot fi oricâte, chiar lângă una activă.
    for (const status of ["written", "written", "conflict", "needs_operator"]) {
      await expect(insertWrite(orderId, { status }), status).resolves.toBeDefined();
    }
    const count = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM crm_status_sheet_writes WHERE order_id = $1`, [orderId]);
    expect(count.rows[0]?.count).toBe(5);
  });

  test("după ce rândul activ se încheie, comanda poate primi o nouă schimbare", async () => {
    const orderId = await seedOrder();
    await insertWrite(orderId, { status: "pending" });
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'written' WHERE order_id = $1`, [orderId]);
    await expect(insertWrite(orderId, { status: "pending" })).resolves.toBeDefined();
  });

  test("rândurile dispar odată cu comanda (cascadă), iar indexurile din plan există", async () => {
    const orderId = await seedOrder();
    await insertWrite(orderId);
    await pool.query("DELETE FROM orders WHERE id = $1", [orderId]);
    expect((await pool.query("SELECT 1 FROM crm_status_sheet_writes")).rowCount).toBe(0);

    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'crm_status_sheet_writes'`,
    );
    const byName = new Map(indexes.rows.map((index) => [index.indexname, index.indexdef]));
    expect(byName.get("crm_status_sheet_writes_status_idx")).toContain("(status)");
    const active = byName.get("crm_status_sheet_writes_one_active_per_order_idx");
    expect(active).toContain("UNIQUE");
    expect(active).toContain("(order_id)");
    expect(active).toMatch(/pending.*writing/);
  });
});
