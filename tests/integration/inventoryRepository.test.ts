import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { createDeliveryRepository } from "../../src/db/deliveryRepository.js";
import {
  createInventoryRepository,
  type InventoryMovementType,
} from "../../src/db/inventoryRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const pool = createPool(databaseUrl);
const repository = createInventoryRepository(pool);
const deliveryRepository = createDeliveryRepository(pool);
const occurredAt = new Date("2026-10-31T10:00:00.000Z");

async function createProduct(sku = `INV-${randomUUID()}`): Promise<string> {
  await pool.query(
    `INSERT INTO products (sku, name, status, source_id)
     VALUES ($1, 'Synthetic inventory product', 'active', 'inventory-test')`,
    [sku],
  );
  return sku;
}

async function createOrderAndDelivery(): Promise<{
  orderId: string;
  deliveryId: string;
}> {
  const contact = await pool.query<{ id: string }>(
    "INSERT INTO contacts (display_name) VALUES ('Inventory customer') RETURNING id",
  );
  const conversation = await pool.query<{ id: string }>(
    "INSERT INTO conversations (contact_id) VALUES ($1) RETURNING id",
    [contact.rows[0]!.id],
  );
  const order = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, channel, created_by_type,
        occurred_at, conversation_id)
     VALUES ('inventory-test', $1, 'draft', 'inventory-test', 'system', now(), $2)
     RETURNING id`,
    [`inventory-order:${randomUUID()}`, conversation.rows[0]!.id],
  );
  const delivery = await deliveryRepository.createDelivery({
    orderId: order.rows[0]!.id,
    courier: "qcn",
    externalCode: `QCN-${randomUUID()}`,
    handedOverAt: occurredAt,
    sourceType: "system",
    externalEventKey: `handover:${randomUUID()}`,
  });
  return { orderId: order.rows[0]!.id, deliveryId: delivery.id };
}

function movement(
  sku: string,
  movementType: InventoryMovementType,
  overrides: Record<string, unknown> = {},
) {
  return {
    sku,
    movementType,
    quantity: 1,
    actorType: "system" as const,
    sourceType: "system" as const,
    sourceId: `event:${randomUUID()}`,
    occurredAt,
    idempotencyKey: `inventory:${randomUUID()}`,
    ...overrides,
  };
}

beforeAll(async () => {
  await runMigrations(pool);
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE TABLE inventory_change_history, inventory_movements,
     inventory_balances, payment_matches, payments, delivery_events, deliveries,
     customer_tasks, order_lines, orders, exceptions, messages, conversations,
     contacts, product_offers, products CASCADE`,
  );
});

afterAll(async () => {
  await pool.end();
});

describe("inventory repository", () => {
  test("records initial stock with balances and old/new history", async () => {
    const sku = await createProduct();

    const recorded = await repository.recordMovement(
      movement(sku, "initial_stock", { quantity: 5 }),
    );

    expect(recorded).toMatchObject({
      sku,
      movement_type: "initial_stock",
      from_state: null,
      to_state: "available",
      quantity: 5,
      source_type: "system",
    });
    expect(await repository.getBalances(sku)).toEqual({
      available: 5,
      reserved: 0,
      at_courier: 0,
      physically_received: 0,
      scrapped: 0,
    });
    const history = await pool.query(
      `SELECT field_name, old_value, new_value, actor_type, source_id
       FROM inventory_change_history WHERE entity_id = $1`,
      [sku],
    );
    expect(history.rows).toEqual([
      {
        field_name: "quantity:available",
        old_value: 0,
        new_value: 5,
        actor_type: "system",
        source_id: recorded.source_id,
      },
    ]);
  });

  test("moves stock from available to reserved, courier and sold", async () => {
    const sku = await createProduct();
    const { orderId, deliveryId } = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock", { quantity: 3 }));
    await repository.recordMovement(movement(sku, "reserve", { quantity: 2, orderId }));
    await repository.recordMovement(
      movement(sku, "handover_to_courier", { quantity: 2, orderId, deliveryId }),
    );
    await repository.recordMovement(
      movement(sku, "delivered", { quantity: 2, orderId, deliveryId }),
    );

    expect(await repository.getBalances(sku)).toEqual({
      available: 1,
      reserved: 0,
      at_courier: 0,
      physically_received: 0,
      scrapped: 0,
    });
  });

  test("does not restock after a courier refusal until physical receipt", async () => {
    const sku = await createProduct();
    const { orderId, deliveryId } = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock"));
    await repository.recordMovement(movement(sku, "reserve", { orderId }));
    await repository.recordMovement(
      movement(sku, "handover_to_courier", { orderId, deliveryId }),
    );

    await deliveryRepository.recordEvent({
      deliveryId,
      eventType: "delivery_attempt",
      occurredAt: new Date(occurredAt.getTime() + 60_000),
      contactResult: "refused",
      sourceType: "operator",
      sourceId: "courier-qcn",
    });
    expect((await repository.getBalances(sku)).at_courier).toBe(1);

    await repository.recordMovement(
      movement(sku, "receive_return", {
        orderId,
        deliveryId,
        occurredAt: new Date(occurredAt.getTime() + 120_000),
      }),
    );
    expect(await repository.getBalances(sku)).toMatchObject({
      at_courier: 0,
      physically_received: 1,
      available: 0,
    });
  });

  test("moves a verified return to available or scrapped", async () => {
    for (const terminal of ["make_available", "scrap"] as const) {
      const sku = await createProduct();
      const { orderId, deliveryId } = await createOrderAndDelivery();
      await repository.recordMovement(movement(sku, "initial_stock"));
      await repository.recordMovement(movement(sku, "reserve", { orderId }));
      await repository.recordMovement(
        movement(sku, "handover_to_courier", { orderId, deliveryId }),
      );
      await repository.recordMovement(
        movement(sku, "receive_return", { orderId, deliveryId }),
      );
      await repository.recordMovement(
        movement(sku, terminal, {
          orderId,
          deliveryId,
          scrapFromState: terminal === "scrap" ? "physically_received" : undefined,
        }),
      );

      expect(await repository.getBalances(sku)).toMatchObject({
        physically_received: 0,
        available: terminal === "make_available" ? 1 : 0,
        scrapped: terminal === "scrap" ? 1 : 0,
      });
    }
  });

  test("rejects insufficient stock without partial movement or history", async () => {
    const sku = await createProduct();
    const { orderId } = await createOrderAndDelivery();

    await expect(
      repository.recordMovement(movement(sku, "reserve", { quantity: 1, orderId })),
    ).rejects.toThrow("inventory_insufficient_stock");

    expect(await repository.getBalances(sku)).toMatchObject({ available: 0, reserved: 0 });
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory_movements")).rows[0].count).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory_change_history")).rows[0].count).toBe(0);
  });

  test("is idempotent for the same event and rejects changed payload", async () => {
    const sku = await createProduct();
    const input = movement(sku, "initial_stock", { quantity: 2 });

    const first = await repository.recordMovement(input);
    const repeated = await repository.recordMovement({ ...input });
    expect(repeated.id).toBe(first.id);
    await expect(
      repository.recordMovement({ ...input, quantity: 3 }),
    ).rejects.toThrow("inventory_idempotency_conflict");
    expect((await repository.getBalances(sku)).available).toBe(2);
  });

  test("serializes concurrent reservations without negative stock", async () => {
    const sku = await createProduct();
    const { orderId } = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock", { quantity: 2 }));

    await Promise.all([
      repository.recordMovement(movement(sku, "reserve", { orderId })),
      repository.recordMovement(movement(sku, "reserve", { orderId })),
    ]);

    expect(await repository.getBalances(sku)).toMatchObject({ available: 0, reserved: 2 });
  });

  test("stores import source, event id and evidence", async () => {
    const sku = await createProduct();

    const row = await repository.recordMovement(
      movement(sku, "initial_stock", {
        actorType: "import",
        sourceType: "import",
        sourceId: "stock-file-2026-10-31.xlsx#row-17",
        evidenceRef: "sha256:synthetic",
      }),
    );

    expect(row).toMatchObject({
      actor_type: "import",
      source_type: "import",
      source_id: "stock-file-2026-10-31.xlsx#row-17",
      evidence_ref: "sha256:synthetic",
    });
  });

  test("blocks inconsistent delivery and order links", async () => {
    const sku = await createProduct();
    const first = await createOrderAndDelivery();
    const second = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock"));
    await repository.recordMovement(movement(sku, "reserve", { orderId: first.orderId }));

    await expect(
      repository.recordMovement(
        movement(sku, "handover_to_courier", {
          orderId: first.orderId,
          deliveryId: second.deliveryId,
        }),
      ),
    ).rejects.toThrow("inventory_delivery_order_mismatch");
  });

  test("does not let one order consume another order's reserved stock", async () => {
    const sku = await createProduct();
    const first = await createOrderAndDelivery();
    const second = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock"));
    await repository.recordMovement(
      movement(sku, "reserve", { orderId: first.orderId }),
    );

    await expect(
      repository.recordMovement(
        movement(sku, "handover_to_courier", {
          orderId: second.orderId,
          deliveryId: second.deliveryId,
        }),
      ),
    ).rejects.toThrow("inventory_insufficient_allocated_stock");
    expect(await repository.getBalances(sku)).toMatchObject({ reserved: 1, at_courier: 0 });
  });

  test("does not let one delivery consume another delivery's courier or returned stock", async () => {
    const sku = await createProduct();
    const first = await createOrderAndDelivery();
    const second = await createOrderAndDelivery();
    await repository.recordMovement(movement(sku, "initial_stock"));
    await repository.recordMovement(movement(sku, "reserve", { orderId: first.orderId }));
    await repository.recordMovement(
      movement(sku, "handover_to_courier", {
        orderId: first.orderId,
        deliveryId: first.deliveryId,
      }),
    );

    await expect(
      repository.recordMovement(
        movement(sku, "receive_return", {
          orderId: second.orderId,
          deliveryId: second.deliveryId,
        }),
      ),
    ).rejects.toThrow("inventory_insufficient_allocated_stock");

    await repository.recordMovement(
      movement(sku, "receive_return", {
        orderId: first.orderId,
        deliveryId: first.deliveryId,
      }),
    );
    await expect(
      repository.recordMovement(
        movement(sku, "make_available", {
          orderId: second.orderId,
          deliveryId: second.deliveryId,
        }),
      ),
    ).rejects.toThrow("inventory_insufficient_allocated_stock");
    expect(await repository.getBalances(sku)).toMatchObject({ physically_received: 1 });
  });

  test("records an exchange with returned SKU A and replacement SKU B independently", async () => {
    const oldSku = await createProduct();
    const replacementSku = await createProduct();
    const exchange = await createOrderAndDelivery();
    for (const sku of [oldSku, replacementSku]) {
      await repository.recordMovement(movement(sku, "initial_stock"));
      await repository.recordMovement(
        movement(sku, "reserve", { orderId: exchange.orderId }),
      );
      await repository.recordMovement(
        movement(sku, "handover_to_courier", {
          orderId: exchange.orderId,
          deliveryId: exchange.deliveryId,
        }),
      );
    }
    await repository.recordMovement(
      movement(oldSku, "receive_return", {
        orderId: exchange.orderId,
        deliveryId: exchange.deliveryId,
      }),
    );
    await repository.recordMovement(
      movement(oldSku, "make_available", {
        orderId: exchange.orderId,
        deliveryId: exchange.deliveryId,
      }),
    );

    expect(await repository.getBalances(oldSku)).toMatchObject({ available: 1, at_courier: 0 });
    expect(await repository.getBalances(replacementSku)).toMatchObject({ available: 0, at_courier: 1 });
    const history = await pool.query<{ entity_id: string; count: number }>(
      `SELECT entity_id, count(*)::int AS count FROM inventory_change_history
       GROUP BY entity_id ORDER BY entity_id`,
    );
    expect(history.rows.map((row) => row.entity_id).sort()).toEqual(
      [oldSku, replacementSku].sort(),
    );
  });

  test("rejects NULL movement shapes and unlinked physical receipt consumption in SQL", async () => {
    const sku = await createProduct();
    const sql = `INSERT INTO inventory_movements
      (sku, movement_type, from_state, to_state, quantity, actor_type,
       source_type, source_id, occurred_at, idempotency_key)
      VALUES ($1,$2,$3,$4,1,'system','system',$5,$6,$7)`;

    await expect(
      pool.query(sql, [sku, "initial_stock", null, null, "null-shape-1", occurredAt, `key:${randomUUID()}`]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(sql, [sku, "reserve", null, "reserved", "null-shape-2", occurredAt, `key:${randomUUID()}`]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(sql, [sku, "make_available", "physically_received", "available", "unlinked-return", occurredAt, `key:${randomUUID()}`]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("rejects invalid source, actor, quantity and movement shapes in SQL", async () => {
    const sku = await createProduct();
    const base = [sku, "initial_stock", null, "available", 1, "system", null, "system", "event-1", occurredAt, "key-1"];
    const sql = `INSERT INTO inventory_movements
      (sku, movement_type, from_state, to_state, quantity, actor_type, actor_id,
       source_type, source_id, occurred_at, idempotency_key)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`;

    for (const [index, value] of [[4, 0], [8, "\t\n"], [10, "  "]] as const) {
      const params = [...base];
      params[index] = value as never;
      await expect(pool.query(sql, params)).rejects.toMatchObject({ code: "23514" });
    }
  });

  test("keeps movements and change history append-only", async () => {
    const sku = await createProduct();
    const row = await repository.recordMovement(movement(sku, "initial_stock"));
    const history = await pool.query<{ id: string }>(
      "SELECT id FROM inventory_change_history WHERE movement_id = $1",
      [row.id],
    );

    await expect(pool.query("DELETE FROM inventory_movements WHERE id = $1", [row.id])).rejects.toThrow(/immutable/i);
    await expect(pool.query("UPDATE inventory_change_history SET field_name='x' WHERE id=$1", [history.rows[0]!.id])).rejects.toThrow(/immutable/i);
  });
});
