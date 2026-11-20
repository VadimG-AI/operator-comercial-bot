import type { Pool, PoolClient } from "pg";

export type InventoryState =
  | "available"
  | "reserved"
  | "at_courier"
  | "physically_received"
  | "scrapped";

export type InventoryMovementType =
  | "initial_stock"
  | "reserve"
  | "release_reservation"
  | "handover_to_courier"
  | "delivered"
  | "receive_return"
  | "make_available"
  | "scrap";

export type InventoryActorType = "operator" | "system" | "import" | "legacy";
export type InventorySourceType = "manual" | "system" | "import" | "legacy";

export interface InventoryMovementRow {
  id: string;
  sku: string;
  order_id: string | null;
  delivery_id: string | null;
  movement_type: InventoryMovementType;
  from_state: InventoryState | null;
  to_state: InventoryState | null;
  quantity: number;
  actor_type: InventoryActorType;
  actor_id: string | null;
  source_type: InventorySourceType;
  source_id: string;
  evidence_ref: string | null;
  occurred_at: Date;
  idempotency_key: string;
  created_at: Date;
}

export interface RecordInventoryMovementInput {
  sku: string;
  movementType: InventoryMovementType;
  quantity: number;
  orderId?: string | null;
  deliveryId?: string | null;
  scrapFromState?: "available" | "physically_received";
  actorType: InventoryActorType;
  actorId?: string | null;
  sourceType: InventorySourceType;
  sourceId: string;
  evidenceRef?: string | null;
  occurredAt: Date;
  idempotencyKey: string;
}

export type InventoryBalances = Record<InventoryState, number>;

const states: InventoryState[] = [
  "available",
  "reserved",
  "at_courier",
  "physically_received",
  "scrapped",
];

function movementStates(
  type: InventoryMovementType,
  scrapFromState?: "available" | "physically_received",
): { from: InventoryState | null; to: InventoryState | null } {
  switch (type) {
    case "initial_stock": return { from: null, to: "available" };
    case "reserve": return { from: "available", to: "reserved" };
    case "release_reservation": return { from: "reserved", to: "available" };
    case "handover_to_courier": return { from: "reserved", to: "at_courier" };
    case "delivered": return { from: "at_courier", to: null };
    case "receive_return": return { from: "at_courier", to: "physically_received" };
    case "make_available": return { from: "physically_received", to: "available" };
    case "scrap":
      if (scrapFromState === undefined) throw new Error("inventory_scrap_source_required");
      return { from: scrapFromState, to: "scrapped" };
  }
}

async function inTransaction<T>(pool: Pool, operation: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await operation(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function emptyBalances(): InventoryBalances {
  return { available: 0, reserved: 0, at_courier: 0, physically_received: 0, scrapped: 0 };
}

export function createInventoryRepository(pool: Pool) {
  return {
    async getBalances(sku: string): Promise<InventoryBalances> {
      const result = await pool.query<{ stock_state: InventoryState; quantity: number }>(
        "SELECT stock_state, quantity FROM inventory_balances WHERE sku = $1",
        [sku],
      );
      const balances = emptyBalances();
      for (const row of result.rows) balances[row.stock_state] = row.quantity;
      return balances;
    },

    async recordMovement(input: RecordInventoryMovementInput): Promise<InventoryMovementRow> {
      if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
        throw new Error("inventory_quantity_invalid");
      }
      const shape = movementStates(input.movementType, input.scrapFromState);
      return inTransaction(pool, async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 734003020))",
          [input.idempotencyKey],
        );
        const existing = await client.query<InventoryMovementRow>(
          "SELECT * FROM inventory_movements WHERE idempotency_key = $1 FOR UPDATE",
          [input.idempotencyKey],
        );
        const found = existing.rows[0];
        if (found !== undefined) {
          const same =
            found.sku === input.sku && found.movement_type === input.movementType &&
            found.quantity === input.quantity && found.order_id === (input.orderId ?? null) &&
            found.delivery_id === (input.deliveryId ?? null) && found.from_state === shape.from &&
            found.to_state === shape.to && found.actor_type === input.actorType &&
            found.actor_id === (input.actorId ?? null) && found.source_type === input.sourceType &&
            found.source_id === input.sourceId && found.evidence_ref === (input.evidenceRef ?? null) &&
            found.occurred_at.getTime() === input.occurredAt.getTime();
          if (!same) throw new Error("inventory_idempotency_conflict");
          return found;
        }

        const product = await client.query("SELECT sku FROM products WHERE sku = $1 FOR UPDATE", [input.sku]);
        if (product.rowCount !== 1) throw new Error("inventory_product_not_found");

        const requiresOrder = ["reserve", "release_reservation", "handover_to_courier", "delivered", "receive_return"].includes(input.movementType);
        const requiresDelivery = ["handover_to_courier", "delivered", "receive_return"].includes(input.movementType);
        if (requiresOrder && input.orderId == null) throw new Error("inventory_order_required");
        if (requiresDelivery && input.deliveryId == null) throw new Error("inventory_delivery_required");
        if (
          (input.movementType === "make_available" ||
            (input.movementType === "scrap" && shape.from === "physically_received")) &&
          (input.orderId == null || input.deliveryId == null)
        ) {
          throw new Error("inventory_physical_return_link_required");
        }
        if (input.deliveryId != null) {
          const delivery = await client.query<{ order_id: string }>(
            "SELECT order_id FROM deliveries WHERE id = $1 FOR UPDATE",
            [input.deliveryId],
          );
          if (delivery.rows[0] === undefined) throw new Error("inventory_delivery_not_found");
          if (delivery.rows[0].order_id !== input.orderId) throw new Error("inventory_delivery_order_mismatch");
        } else if (input.orderId != null) {
          const order = await client.query("SELECT id FROM orders WHERE id = $1 FOR UPDATE", [input.orderId]);
          if (order.rowCount !== 1) throw new Error("inventory_order_not_found");
        }

        await client.query(
          `INSERT INTO inventory_balances (sku, stock_state)
           SELECT $1, unnest($2::text[])
           ON CONFLICT (sku, stock_state) DO NOTHING`,
          [input.sku, states],
        );
        const locked = await client.query<{ stock_state: InventoryState; quantity: number }>(
          `SELECT stock_state, quantity FROM inventory_balances
           WHERE sku = $1 ORDER BY stock_state FOR UPDATE`,
          [input.sku],
        );
        const balances = emptyBalances();
        for (const row of locked.rows) balances[row.stock_state] = row.quantity;
        if (shape.from !== null && balances[shape.from] < input.quantity) {
          throw new Error("inventory_insufficient_stock");
        }

        let allocatedQuantity: number | undefined;
        if (input.movementType === "release_reservation" || input.movementType === "handover_to_courier") {
          const allocated = await client.query<{ quantity: number }>(
            `SELECT COALESCE(SUM(CASE
               WHEN movement_type = 'reserve' THEN quantity
               WHEN movement_type IN ('release_reservation', 'handover_to_courier') THEN -quantity
               ELSE 0 END), 0)::int AS quantity
             FROM inventory_movements WHERE sku = $1 AND order_id = $2`,
            [input.sku, input.orderId],
          );
          allocatedQuantity = allocated.rows[0]!.quantity;
        } else if (input.movementType === "delivered" || input.movementType === "receive_return") {
          const allocated = await client.query<{ quantity: number }>(
            `SELECT COALESCE(SUM(CASE
               WHEN movement_type = 'handover_to_courier' THEN quantity
               WHEN movement_type IN ('delivered', 'receive_return') THEN -quantity
               ELSE 0 END), 0)::int AS quantity
             FROM inventory_movements WHERE sku = $1 AND delivery_id = $2`,
            [input.sku, input.deliveryId],
          );
          allocatedQuantity = allocated.rows[0]!.quantity;
        } else if (
          input.movementType === "make_available" ||
          (input.movementType === "scrap" && shape.from === "physically_received")
        ) {
          const allocated = await client.query<{ quantity: number }>(
            `SELECT COALESCE(SUM(CASE
               WHEN movement_type = 'receive_return' THEN quantity
               WHEN movement_type = 'make_available'
                 OR (movement_type = 'scrap' AND from_state = 'physically_received') THEN -quantity
               ELSE 0 END), 0)::int AS quantity
             FROM inventory_movements WHERE sku = $1 AND delivery_id = $2`,
            [input.sku, input.deliveryId],
          );
          allocatedQuantity = allocated.rows[0]!.quantity;
        }
        if (allocatedQuantity !== undefined && allocatedQuantity < input.quantity) {
          throw new Error("inventory_insufficient_allocated_stock");
        }

        const inserted = await client.query<InventoryMovementRow>(
          `INSERT INTO inventory_movements
             (sku, order_id, delivery_id, movement_type, from_state, to_state,
              quantity, actor_type, actor_id, source_type, source_id, evidence_ref,
              occurred_at, idempotency_key)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [input.sku, input.orderId ?? null, input.deliveryId ?? null, input.movementType,
           shape.from, shape.to, input.quantity, input.actorType, input.actorId ?? null,
           input.sourceType, input.sourceId, input.evidenceRef ?? null, input.occurredAt,
           input.idempotencyKey],
        );
        const movement = inserted.rows[0]!;

        const changes: Array<{ state: InventoryState; oldValue: number; newValue: number }> = [];
        if (shape.from !== null) {
          changes.push({ state: shape.from, oldValue: balances[shape.from], newValue: balances[shape.from] - input.quantity });
        }
        if (shape.to !== null) {
          const oldValue = balances[shape.to];
          changes.push({ state: shape.to, oldValue, newValue: oldValue + input.quantity });
        }
        for (const change of changes) {
          await client.query(
            `UPDATE inventory_balances SET quantity = $3, updated_at = now()
             WHERE sku = $1 AND stock_state = $2`,
            [input.sku, change.state, change.newValue],
          );
          await client.query(
            `INSERT INTO inventory_change_history
               (movement_id, entity_type, entity_id, field_name, old_value, new_value,
                actor_type, actor_id, source_type, source_id, changed_at)
             VALUES ($1, 'inventory_balance', $2, $3, to_jsonb($4::int), to_jsonb($5::int),
                     $6, $7, $8, $9, $10)`,
            [movement.id, input.sku, `quantity:${change.state}`, change.oldValue,
             change.newValue, input.actorType, input.actorId ?? null, input.sourceType,
             input.sourceId, input.occurredAt],
          );
        }
        return movement;
      });
    },
  };
}
