import type { Pool, PoolClient } from "pg";

export type PaymentProvider =
  | "qcn"
  | "nova_post"
  | "posta_moldovei"
  | "fan_courier"
  | "evs_curier";

export type PaymentStatus = "unmatched" | "matched" | "exception";
export type PaymentMatchStatus = "matched" | "exception";
export type PaymentMatchMethod = "external_code_and_amount" | "manual_review";
export type PaymentActorType = "system" | "operator";
export type PaymentAmountInput = number | string;

export interface PaymentRow {
  id: string;
  provider: PaymentProvider;
  external_payment_id: string;
  source_document: string;
  external_delivery_code: string | null;
  received_at: Date;
  currency: "MDL";
  gross_amount: string;
  commission_amount: string;
  net_amount: string;
  idempotency_key: string;
  status: PaymentStatus;
  created_at: Date;
  updated_at: Date;
}

export interface PaymentMatchRow {
  id: string;
  payment_id: string;
  order_id: string | null;
  delivery_id: string | null;
  status: PaymentMatchStatus;
  difference_amount: string | null;
  reason_code: string | null;
  match_method: PaymentMatchMethod;
  actor_type: PaymentActorType;
  actor_id: string | null;
  matched_at: Date;
  created_at: Date;
}

export interface RecordPaymentInput {
  provider: PaymentProvider;
  externalPaymentId: string;
  sourceDocument: string;
  externalDeliveryCode?: string | null;
  receivedAt: Date;
  grossAmount: PaymentAmountInput;
  commissionAmount: PaymentAmountInput;
  idempotencyKey: string;
}

export interface MatchPaymentInput {
  paymentId: string;
  orderId: string;
  actorType: PaymentActorType;
  actorId?: string | null;
  matchedAt: Date;
}

function normalizePaymentAmount(value: PaymentAmountInput): string {
  if (typeof value === "string") {
    const normalized = value.trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) {
      throw new Error("payment_amount_precision_invalid");
    }
    const [whole, fraction = ""] = normalized.split(".");
    return `${whole}.${fraction.padEnd(2, "0")}`;
  }

  if (!Number.isFinite(value) || value < 0) {
    throw new Error("payment_amount_precision_invalid");
  }
  const normalized = value.toFixed(2);
  if (Math.abs(value - Number(normalized)) > 1e-9) {
    throw new Error("payment_amount_precision_invalid");
  }
  return normalized;
}

interface PaymentRepository {
  recordPayment(input: RecordPaymentInput): Promise<PaymentRow>;
  matchPayment(input: MatchPaymentInput): Promise<PaymentMatchRow>;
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

export function createPaymentRepository(pool: Pool): PaymentRepository {
  return {
    async recordPayment(input: RecordPaymentInput): Promise<PaymentRow> {
      const grossAmount = normalizePaymentAmount(input.grossAmount);
      const commissionAmount = normalizePaymentAmount(input.commissionAmount);
      return inTransaction(pool, async (client) => {
        await client.query(
          "SELECT pg_advisory_xact_lock(hashtextextended($1, 734003018))",
          [input.idempotencyKey],
        );
        const inserted = await client.query<PaymentRow>(
          `INSERT INTO payments
             (provider, external_payment_id, source_document, external_delivery_code,
              received_at, gross_amount, commission_amount, idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING *`,
          [
            input.provider,
            input.externalPaymentId,
            input.sourceDocument,
            input.externalDeliveryCode ?? null,
            input.receivedAt,
            grossAmount,
            commissionAmount,
            input.idempotencyKey,
          ],
        );
        const insertedPayment = inserted.rows[0];
        if (insertedPayment !== undefined) {
          return insertedPayment;
        }

        const existingResult = await client.query<PaymentRow>(
          `SELECT * FROM payments
            WHERE idempotency_key = $1
            FOR UPDATE`,
          [input.idempotencyKey],
        );
        const existingPayment = existingResult.rows[0];
        if (existingPayment === undefined) {
          throw new Error("payment_idempotency_conflict");
        }

        const payloadResult = await client.query<{ same_payload: boolean }>(
          `SELECT
             provider = $2
             AND external_payment_id = $3
             AND source_document = $4
             AND external_delivery_code IS NOT DISTINCT FROM $5::text
             AND received_at = $6::timestamptz
             AND gross_amount = $7::numeric
             AND commission_amount = $8::numeric AS same_payload
           FROM payments
           WHERE id = $1`,
          [
            existingPayment.id,
            input.provider,
            input.externalPaymentId,
            input.sourceDocument,
            input.externalDeliveryCode ?? null,
            input.receivedAt,
            grossAmount,
            commissionAmount,
          ],
        );
        if (payloadResult.rows[0]?.same_payload !== true) {
          throw new Error("payment_idempotency_conflict");
        }

        return existingPayment;
      });
    },

    async matchPayment(input: MatchPaymentInput): Promise<PaymentMatchRow> {
      return inTransaction(pool, async (client) => {
        const paymentResult = await client.query<{ id: string; provider: PaymentProvider }>(
          "SELECT id, provider FROM payments WHERE id = $1 FOR UPDATE",
          [input.paymentId],
        );
        const payment = paymentResult.rows[0];
        if (payment === undefined) {
          throw new Error("payment_not_found");
        }

        const existingMatchResult = await client.query<PaymentMatchRow>(
          "SELECT * FROM payment_matches WHERE payment_id = $1 FOR UPDATE",
          [input.paymentId],
        );
        const existingMatch = existingMatchResult.rows[0];
        if (existingMatch !== undefined) {
          if (existingMatch.order_id === input.orderId) {
            return existingMatch;
          }
          throw new Error("payment_already_reconciled");
        }

        const orderResult = await client.query<{ id: string; total_amount: string }>(
          "SELECT id, total_amount::text FROM orders WHERE id = $1 FOR UPDATE",
          [input.orderId],
        );
        const order = orderResult.rows[0];
        if (order === undefined) {
          throw new Error("payment_order_not_found");
        }

        const deliveryResult = await client.query<{
          id: string;
          courier: PaymentProvider;
          external_code: string | null;
        }>(
          "SELECT id, courier, external_code FROM deliveries WHERE order_id = $1 FOR UPDATE",
          [input.orderId],
        );
        const delivery = deliveryResult.rows[0];

        if (delivery === undefined) {
          const differenceResult = await client.query<{ difference_amount: string }>(
            `SELECT (gross_amount - $2::numeric)::text AS difference_amount
               FROM payments WHERE id = $1`,
            [input.paymentId, order.total_amount],
          );
          const differenceAmount = differenceResult.rows[0]!.difference_amount;
          const match = await client.query<PaymentMatchRow>(
            `INSERT INTO payment_matches
               (payment_id, order_id, delivery_id, status, difference_amount,
                reason_code, match_method, actor_type, actor_id, matched_at)
             VALUES ($1, $2, NULL, 'exception', $3, 'delivery_missing',
                     'manual_review', $4, $5, $6)
             RETURNING *`,
            [
              input.paymentId,
              input.orderId,
              differenceAmount,
              input.actorType,
              input.actorId ?? null,
              input.matchedAt,
            ],
          );
          await client.query(
            "UPDATE payments SET status = 'exception', updated_at = now() WHERE id = $1",
            [input.paymentId],
          );
          return match.rows[0]!;
        }

        const comparison = await client.query<{
          courier_matches: boolean;
          code_matches: boolean;
          amount_matches: boolean;
          difference_amount: string;
        }>(
          `SELECT
             p.provider = d.courier AS courier_matches,
             p.external_delivery_code IS NOT NULL
               AND d.external_code IS NOT NULL
               AND p.external_delivery_code = d.external_code AS code_matches,
             p.gross_amount - o.total_amount = 0 AS amount_matches,
             (p.gross_amount - o.total_amount)::text AS difference_amount
           FROM payments AS p
           JOIN orders AS o ON o.id = $2
           JOIN deliveries AS d ON d.id = $3
           WHERE p.id = $1`,
          [input.paymentId, input.orderId, delivery.id],
        );
        const compared = comparison.rows[0]!;
        const matched =
          compared.courier_matches && compared.code_matches && compared.amount_matches;
        const reasonCode = compared.courier_matches
          ? compared.code_matches
            ? "amount_mismatch"
            : "external_code_mismatch"
          : "courier_mismatch";
        const status: PaymentMatchStatus = matched ? "matched" : "exception";
        const matchMethod: PaymentMatchMethod = matched
          ? "external_code_and_amount"
          : "manual_review";

        const match = await client.query<PaymentMatchRow>(
          `INSERT INTO payment_matches
             (payment_id, order_id, delivery_id, status, difference_amount,
              reason_code, match_method, actor_type, actor_id, matched_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            input.paymentId,
            input.orderId,
            delivery.id,
            status,
            compared.difference_amount,
            matched ? null : reasonCode,
            matchMethod,
            input.actorType,
            input.actorId ?? null,
            input.matchedAt,
          ],
        );
        await client.query(
          "UPDATE payments SET status = $2, updated_at = now() WHERE id = $1",
          [input.paymentId, status],
        );
        return match.rows[0]!;
      });
    },
  };
}
