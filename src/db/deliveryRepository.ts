import type { Pool, PoolClient } from "pg";

export type DeliveryCourier =
  | "qcn"
  | "nova_post"
  | "posta_moldovei"
  | "fan_courier"
  | "evs_curier";

export type DeliveryStatus =
  | "handed_to_courier"
  | "delivered"
  | "physically_returned";

export type DeliveryContactResult =
  | "answered"
  | "no_answer"
  | "postponed"
  | "refused";

export type DeliveryEventType =
  | "handed_over"
  | "delivery_attempt"
  | "delivered"
  | "physically_returned"
  | "external_update";

export type DeliveryRecordableEventType = Exclude<DeliveryEventType, "handed_over">;

export type DeliveryEventSourceType = "operator" | "system" | "import" | "legacy";

export interface DeliveryRow {
  id: string;
  order_id: string;
  courier: DeliveryCourier;
  external_code: string | null;
  status: DeliveryStatus;
  handed_over_at: Date;
  contact_result: DeliveryContactResult | null;
  next_attempt_at: Date | null;
  courier_comment: string | null;
  last_event_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface DeliveryEventRow {
  id: string;
  delivery_id: string;
  event_type: DeliveryEventType;
  occurred_at: Date;
  attempt_number: number | null;
  contact_result: DeliveryContactResult | null;
  next_attempt_at: Date | null;
  comment: string | null;
  source_type: DeliveryEventSourceType;
  source_id: string | null;
  external_event_key: string | null;
  created_at: Date;
}

export interface CreateDeliveryInput {
  orderId: string;
  courier: DeliveryCourier;
  externalCode?: string | null;
  handedOverAt: Date;
  sourceType: DeliveryEventSourceType;
  sourceId?: string | null;
  externalEventKey?: string | null;
}

export interface RecordDeliveryEventInput {
  deliveryId: string;
  eventType: DeliveryRecordableEventType;
  occurredAt: Date;
  contactResult?: DeliveryContactResult | null;
  nextAttemptAt?: Date | null;
  comment?: string | null;
  sourceType: DeliveryEventSourceType;
  sourceId?: string | null;
  externalEventKey?: string | null;
}

interface DeliveryRepository {
  createDelivery(input: CreateDeliveryInput): Promise<DeliveryRow>;
  recordEvent(input: RecordDeliveryEventInput): Promise<DeliveryEventRow>;
}

async function inTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) {
      await client.query("ROLLBACK");
    }
    throw error;
  } finally {
    client.release();
  }
}

export function createDeliveryRepository(pool: Pool): DeliveryRepository {
  return {
    async createDelivery(input: CreateDeliveryInput): Promise<DeliveryRow> {
      return inTransaction(pool, async (client) => {
        if (
          (input.courier === "fan_courier" || input.courier === "evs_curier") &&
          input.sourceType !== "legacy"
        ) {
          throw new Error("delivery_legacy_courier_requires_legacy_source_type");
        }

        const order = await client.query<{ id: string }>(
          "SELECT id FROM orders WHERE id = $1 FOR UPDATE",
          [input.orderId],
        );
        if (order.rowCount === 0) {
          throw new Error("delivery_order_not_found");
        }

        const result = await client.query<DeliveryRow>(
          `INSERT INTO deliveries
             (order_id, courier, external_code, status, handed_over_at, last_event_at)
           VALUES ($1, $2, $3, 'handed_to_courier', $4, $4)
           RETURNING *`,
          [input.orderId, input.courier, input.externalCode ?? null, input.handedOverAt],
        );
        const delivery = result.rows[0]!;

        await client.query(
          `INSERT INTO delivery_events
             (delivery_id, event_type, occurred_at, source_type, source_id, external_event_key)
           VALUES ($1, 'handed_over', $2, $3, $4, $5)`,
          [
            delivery.id,
            input.handedOverAt,
            input.sourceType,
            input.sourceId ?? null,
            input.externalEventKey ?? null,
          ],
        );

        return delivery;
      });
    },

    async recordEvent(input: RecordDeliveryEventInput): Promise<DeliveryEventRow> {
      return inTransaction(pool, async (client) => {
        const deliveryResult = await client.query<{
          id: string;
          courier: DeliveryCourier;
          status: DeliveryStatus;
          last_event_at: Date;
        }>(
          `SELECT id, courier, status, last_event_at
             FROM deliveries WHERE id = $1 FOR UPDATE`,
          [input.deliveryId],
        );
        const delivery = deliveryResult.rows[0];
        if (delivery === undefined) {
          throw new Error("delivery_not_found");
        }

        if (input.externalEventKey != null) {
          const existingEvent = await client.query<DeliveryEventRow>(
            `SELECT * FROM delivery_events
              WHERE delivery_id = $1 AND external_event_key = $2`,
            [input.deliveryId, input.externalEventKey],
          );
          const existing = existingEvent.rows[0];
          if (existing !== undefined) {
            return existing;
          }
        }

        if (delivery.status !== "handed_to_courier") {
          throw new Error("delivery_terminal_state");
        }
        if (input.occurredAt.getTime() < delivery.last_event_at.getTime()) {
          throw new Error("delivery_event_occurred_before_last_event_at");
        }
        if (input.eventType === "delivery_attempt" && delivery.courier !== "qcn") {
          throw new Error("delivery_attempt_supported_only_for_qcn");
        }

        let attemptNumber: number | null = null;
        if (input.eventType === "delivery_attempt") {
          const latest = await client.query<{ max_attempt_number: number }>(
            `SELECT COALESCE(MAX(attempt_number), 0)::int AS max_attempt_number
               FROM delivery_events WHERE delivery_id = $1`,
            [input.deliveryId],
          );
          attemptNumber = latest.rows[0]!.max_attempt_number + 1;
        }

        const eventResult = await client.query<DeliveryEventRow>(
          `INSERT INTO delivery_events
             (delivery_id, event_type, occurred_at, attempt_number, contact_result,
              next_attempt_at, comment, source_type, source_id, external_event_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            input.deliveryId,
            input.eventType,
            input.occurredAt,
            attemptNumber,
            input.contactResult ?? null,
            input.nextAttemptAt ?? null,
            input.comment ?? null,
            input.sourceType,
            input.sourceId ?? null,
            input.externalEventKey ?? null,
          ],
        );
        const event = eventResult.rows[0]!;

        if (input.eventType === "delivery_attempt") {
          await client.query(
            `UPDATE deliveries
                SET contact_result = $2,
                    next_attempt_at = $3,
                    courier_comment = $4,
                    last_event_at = $5,
                    updated_at = now()
              WHERE id = $1`,
            [
              input.deliveryId,
              input.contactResult ?? null,
              input.nextAttemptAt ?? null,
              input.comment ?? null,
              input.occurredAt,
            ],
          );
        } else if (input.eventType === "delivered" || input.eventType === "physically_returned") {
          await client.query(
            `UPDATE deliveries
                SET status = $2,
                    contact_result = NULL,
                    next_attempt_at = NULL,
                    courier_comment = NULL,
                    last_event_at = $3,
                    updated_at = now()
              WHERE id = $1`,
            [input.deliveryId, input.eventType, input.occurredAt],
          );
        } else {
          await client.query(
            `UPDATE deliveries
                SET last_event_at = $2, updated_at = now()
              WHERE id = $1`,
            [input.deliveryId, input.occurredAt],
          );
        }

        return event;
      });
    },
  };
}
