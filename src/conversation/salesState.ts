import type { Pool, PoolClient, QueryResultRow } from "pg";

import type { ResolvedProductContext } from "../ai/productContextResolver.js";
import {
  reduceOrderState,
  type OrderStateEvidence,
  type OrderStatePatch,
} from "./orderStateReducer.js";
import {
  resolveInboundOwnership as resolveInboundOwnershipValue,
  type SalesOwnership,
  type SalesOwner,
  type SalesOwnerSource,
} from "./ownership.js";

export type SalesState = SalesOwnership & {
  conversationId: string;
  productSku: string | null;
  productName: string | null;
  productSourceId: string | null;
  productConfidence: number | null;
  quantity: number | null;
  acceptedOfferTotal: number | null;
  customerName: string | null;
  phone: string | null;
  deliveryAddress: string | null;
  deliveryMethod: string | null;
  isTransnistria: boolean;
  confirmedByCustomer: boolean;
  lastInboundMessageId: string | null;
  lastDecisionId: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
};

type SalesStateRow = QueryResultRow & {
  conversation_id: string;
  owner: SalesOwner;
  owner_source: SalesOwnerSource;
  owner_until: Date | null;
  product_sku: string | null;
  product_name: string | null;
  product_source_id: string | null;
  product_confidence: string | number | null;
  quantity: number | null;
  accepted_offer_total: string | number | null;
  customer_name: string | null;
  phone: string | null;
  delivery_address: string | null;
  delivery_method: string | null;
  is_transnistria: boolean;
  confirmed_by_customer: boolean;
  last_inbound_message_id: string | null;
  last_decision_id: string | null;
  version: number;
  created_at: Date;
  updated_at: Date;
};

export type SalesStateStore = {
  get(conversationId: string, client?: PoolClient): Promise<SalesState | undefined>;
  ensure(conversationId: string, client?: PoolClient): Promise<SalesState>;
  claimOwnership(
    conversationId: string,
    ownership: SalesOwnership,
    client?: PoolClient,
  ): Promise<void>;
  saveProductContext(
    conversationId: string,
    context: ResolvedProductContext,
    expectedVersion: number | null,
    client?: PoolClient,
  ): Promise<boolean>;
  saveDecisionState(
    conversationId: string,
    input: SaveDecisionStateInput,
    client?: PoolClient,
  ): Promise<SalesState | undefined>;
  resolveInboundOwnership(
    conversationId: string,
    now: Date,
    client?: PoolClient,
    lastInboundMessageId?: string,
  ): Promise<SalesState | undefined>;
  resumeAiAfterOwnOutboundEcho(
    conversationId: string,
    client: PoolClient,
  ): Promise<void>;
};

export type SaveDecisionStateInput = {
  expectedVersion: number;
  lastInboundMessageId: string;
  lastDecisionId: string;
  orderPatch: OrderStatePatch;
  evidence?: OrderStateEvidence;
  productContext?: ResolvedProductContext;
  passiveOrderCapture?: boolean;
};

function numberOrNull(value: string | number | null): number | null {
  if (value === null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function mapSalesState(row: SalesStateRow): SalesState {
  return {
    conversationId: row.conversation_id,
    owner: row.owner,
    ownerSource: row.owner_source,
    ownerUntil: row.owner_until,
    productSku: row.product_sku,
    productName: row.product_name,
    productSourceId: row.product_source_id,
    productConfidence: numberOrNull(row.product_confidence),
    quantity: row.quantity,
    acceptedOfferTotal: numberOrNull(row.accepted_offer_total),
    customerName: row.customer_name,
    phone: row.phone,
    deliveryAddress: row.delivery_address,
    deliveryMethod: row.delivery_method,
    isTransnistria: row.is_transnistria,
    confirmedByCustomer: row.confirmed_by_customer,
    lastInboundMessageId: row.last_inbound_message_id,
    lastDecisionId: row.last_decision_id,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createSalesStateStore(pool: Pool): SalesStateStore {
  async function saveOwnership(
    conversationId: string,
    ownership: SalesOwnership,
    client?: PoolClient,
  ): Promise<void> {
    const queryable = client ?? pool;
    await queryable.query(
      `INSERT INTO conversation_sales_state
         (conversation_id, owner, owner_source, owner_until)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (conversation_id) DO UPDATE
       SET owner = EXCLUDED.owner,
           owner_source = EXCLUDED.owner_source,
           owner_until = EXCLUDED.owner_until,
           version = conversation_sales_state.version + 1,
           updated_at = now()
       WHERE NOT (
         conversation_sales_state.owner = 'human'
         AND conversation_sales_state.owner_source = 'dashboard'
         AND EXCLUDED.owner = 'human'
         AND EXCLUDED.owner_source = 'meta'
       )`,
      [
        conversationId,
        ownership.owner,
        ownership.ownerSource,
        ownership.ownerUntil,
      ],
    );
  }

  async function ensureState(
    conversationId: string,
    queryable: Pick<Pool, "query"> | PoolClient,
    forUpdate: boolean,
  ): Promise<SalesState> {
    await queryable.query(
      `INSERT INTO conversation_sales_state
         (conversation_id, owner, owner_source, owner_until)
       SELECT conversation.id,
              CASE conversation.state
                WHEN 'NEEDS_OPERATOR' THEN 'operator_required'
                WHEN 'PRELUATA_MANUAL' THEN 'human'
                WHEN 'CLOSED' THEN 'operator_required'
                ELSE 'ai'
              END,
              CASE conversation.state
                WHEN 'PRELUATA_MANUAL' THEN
                  CASE WHEN conversation.manual_pause_until IS NULL THEN 'dashboard' ELSE 'meta' END
                WHEN 'NEEDS_OPERATOR' THEN 'ai'
                WHEN 'CLOSED' THEN 'ai'
                ELSE 'system'
              END,
              CASE WHEN conversation.state = 'PRELUATA_MANUAL'
                         AND conversation.manual_pause_until IS NOT NULL
                   THEN conversation.manual_pause_until
                   ELSE NULL
              END
       FROM conversations AS conversation
       WHERE conversation.id = $1
       ON CONFLICT (conversation_id) DO NOTHING`,
      [conversationId],
    );
    const selected = await queryable.query<SalesStateRow>(
      `SELECT * FROM conversation_sales_state WHERE conversation_id = $1${forUpdate ? " FOR UPDATE" : ""}`,
      [conversationId],
    );
    const row = selected.rows[0];
    if (row === undefined) {
      throw new Error(`Conversation not found while ensuring sales state: ${conversationId}`);
    }
    return mapSalesState(row);
  }

  async function saveDecisionState(
    conversationId: string,
    input: SaveDecisionStateInput,
    queryable: PoolClient,
  ): Promise<SalesState | undefined> {
    const selected = await queryable.query<SalesStateRow>(
      `SELECT * FROM conversation_sales_state WHERE conversation_id = $1 FOR UPDATE`,
      [conversationId],
    );
    const currentRow = selected.rows[0];
    if (currentRow === undefined) return undefined;
    const current = mapSalesState(currentRow);
    const passiveOwnerAllowed =
      input.passiveOrderCapture === true &&
      (current.owner === "human" || current.owner === "operator_required");
    if (
      (current.owner !== "ai" && !passiveOwnerAllowed) ||
      current.version !== input.expectedVersion ||
      current.lastInboundMessageId !== input.lastInboundMessageId ||
      current.lastDecisionId === input.lastDecisionId
    ) {
      return undefined;
    }

    const reduced = reduceOrderState(current, input.orderPatch, input.evidence);
    const productContext = input.productContext;
    const primary = productContext?.primary ?? null;
    const sourceId = productContext?.sourceId?.trim() || primary?.sourceId || null;
    const confidence = productContext?.confidence ?? null;
    const hasVerifiedProductContext =
      primary !== null &&
      sourceId !== null &&
      sourceId.length > 0 &&
      confidence !== null &&
      Number.isFinite(confidence) &&
      confidence > 0 &&
      confidence <= 1;
    const next: SalesState = hasVerifiedProductContext
      ? {
          ...reduced,
          productSku: primary.sku,
          productName: primary.title,
          productSourceId: sourceId,
          productConfidence: confidence,
        }
      : reduced;

    const updated = await queryable.query<SalesStateRow>(
      `UPDATE conversation_sales_state
       SET product_sku = $3,
           product_name = $4,
           product_source_id = $5,
           product_confidence = $6,
           quantity = $7,
           accepted_offer_total = $8,
           customer_name = $9,
           phone = $10,
           delivery_address = $11,
           delivery_method = $12,
           is_transnistria = $13,
           confirmed_by_customer = $14,
           last_inbound_message_id = $15,
           last_decision_id = $16,
           version = version + 1,
           updated_at = now()
       WHERE conversation_id = $1
         AND version = $2
         AND (
           owner = 'ai'
           OR ($17::boolean IS TRUE AND owner IN ('human', 'operator_required'))
         )
         AND last_inbound_message_id = $15
         AND (last_decision_id IS NULL OR last_decision_id <> $16)
       RETURNING *`,
      [
        conversationId,
        input.expectedVersion,
        next.productSku,
        next.productName,
        next.productSourceId,
        next.productConfidence,
        next.quantity,
        next.acceptedOfferTotal,
        next.customerName,
        next.phone,
        next.deliveryAddress,
        next.deliveryMethod,
        next.isTransnistria,
        next.confirmedByCustomer,
        input.lastInboundMessageId,
        input.lastDecisionId,
        input.passiveOrderCapture === true,
      ],
    );
    const row = updated.rows[0];
    return row === undefined ? undefined : mapSalesState(row);
  }

  async function resolveInboundOwnershipWithClient(
    conversationId: string,
    now: Date,
    client: PoolClient,
    lastInboundMessageId?: string,
  ): Promise<SalesState | undefined> {
    const current = await ensureState(conversationId, client, true);
    const resolved = resolveInboundOwnershipValue(current, now);
    const inboundChanged =
      lastInboundMessageId !== undefined &&
      lastInboundMessageId !== current.lastInboundMessageId;
    const ownershipChanged =
      resolved.owner !== current.owner ||
      resolved.ownerSource !== current.ownerSource ||
      resolved.ownerUntil?.getTime() !== current.ownerUntil?.getTime();
    if (!inboundChanged && !ownershipChanged) return current;

    const updated = await client.query<SalesStateRow>(
      `UPDATE conversation_sales_state
       SET owner = $2,
           owner_source = $3,
           owner_until = $4,
           last_inbound_message_id = COALESCE($5, last_inbound_message_id),
           version = version + 1,
           updated_at = now()
       WHERE conversation_id = $1
       RETURNING *`,
      [
        conversationId,
        resolved.owner,
        resolved.ownerSource,
        resolved.ownerUntil,
        lastInboundMessageId ?? null,
      ],
    );
    const row = updated.rows[0];
    return row === undefined ? undefined : mapSalesState(row);
  }

  return {
    async get(conversationId, client) {
      const result = await (client ?? pool).query<SalesStateRow>(
        `SELECT * FROM conversation_sales_state WHERE conversation_id = $1`,
        [conversationId],
      );
      const row = result.rows[0];
      return row === undefined ? undefined : mapSalesState(row);
    },

    async ensure(conversationId, client) {
      return ensureState(conversationId, client ?? pool, client !== undefined);
    },

    claimOwnership: saveOwnership,

    async saveProductContext(conversationId, context, expectedVersion, client) {
      const primary = context.primary;
      const sourceId = context.sourceId?.trim();
      if (
        primary === null ||
        sourceId === undefined ||
        sourceId.length === 0 ||
        !Number.isFinite(context.confidence) ||
        context.confidence <= 0 ||
        context.confidence > 1
      ) {
        return false;
      }

      const saved = await (client ?? pool).query<{ version: number }>(
        `WITH inserted AS (
           INSERT INTO conversation_sales_state
             (conversation_id, product_sku, product_name, product_source_id, product_confidence)
           SELECT $1, $2, $3, $4, $5
           WHERE $6::integer IS NULL
           ON CONFLICT (conversation_id) DO NOTHING
           RETURNING version
         ), updated AS (
           UPDATE conversation_sales_state
           SET product_sku = $2,
               product_name = $3,
               product_source_id = $4,
               product_confidence = $5,
               version = version + 1,
               updated_at = now()
           WHERE conversation_id = $1
             AND $6::integer IS NOT NULL
             AND version = $6
             AND owner = 'ai'
           RETURNING version
         )
         SELECT version FROM inserted
         UNION ALL
         SELECT version FROM updated
         LIMIT 1`,
        [
          conversationId,
          primary.sku,
          primary.title,
          sourceId,
          context.confidence,
          expectedVersion,
        ],
      );
      return saved.rows.length > 0;
    },

    async saveDecisionState(conversationId, input, client) {
      if (client !== undefined) {
        return saveDecisionState(conversationId, input, client);
      }
      const transactionClient = await pool.connect();
      try {
        await transactionClient.query("BEGIN");
        const saved = await saveDecisionState(conversationId, input, transactionClient);
        await transactionClient.query("COMMIT");
        return saved;
      } catch (error) {
        await transactionClient.query("ROLLBACK");
        throw error;
      } finally {
        transactionClient.release();
      }
    },

    async resolveInboundOwnership(conversationId, now, client, lastInboundMessageId) {
      if (client !== undefined) {
        return resolveInboundOwnershipWithClient(
          conversationId,
          now,
          client,
          lastInboundMessageId,
        );
      }
      const transactionClient = await pool.connect();
      try {
        await transactionClient.query("BEGIN");
        const resolved = await resolveInboundOwnershipWithClient(
          conversationId,
          now,
          transactionClient,
          lastInboundMessageId,
        );
        await transactionClient.query("COMMIT");
        return resolved;
      } catch (error) {
        await transactionClient.query("ROLLBACK");
        throw error;
      } finally {
        transactionClient.release();
      }
    },

    async resumeAiAfterOwnOutboundEcho(conversationId, client) {
      await client.query(
        `UPDATE conversation_sales_state
         SET owner = 'ai', owner_source = 'system', owner_until = NULL,
             version = version + 1, updated_at = now()
         WHERE conversation_id = $1
           AND owner = 'human' AND owner_source = 'meta'
           AND owner_until IS NOT NULL`,
        [conversationId],
      );
    },
  };
}
