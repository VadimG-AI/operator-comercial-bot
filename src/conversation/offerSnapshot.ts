import type { Pool, PoolClient, QueryResultRow } from "pg";

import type { AdProductHint } from "../ai/sellerV3.js";

export type OfferSnapshotSourceKind =
  | "ad"
  | "landing"
  | "comment"
  | "page_message"
  | "customer_correction";

export type OfferSnapshotChangeReason =
  | "initial_verified"
  | "verified_new_offer"
  | "explicit_customer_correction"
  | "verified_backfill";

export type OfferSnapshotOffer = {
  sku: string;
  quantity: number;
  productPrice: number;
  deliveryPrice: number | null;
  totalPrice: number;
  deliveryIncluded: boolean;
};

export type OfferSnapshotBundle = {
  totalPrice: number;
  lines: Array<{ sku: string; quantity: number; productPrice: number }>;
};

export type ConversationOfferSnapshotCandidate = {
  conversationId: string;
  productName: string;
  productSkus: string[];
  offers: OfferSnapshotOffer[];
  bundles: OfferSnapshotBundle[];
  currency: "MDL";
  sourceKind: OfferSnapshotSourceKind;
  sourceId: string;
  sourceMessageId: string | null;
  sourceObservedAt: Date;
  changeReason: OfferSnapshotChangeReason;
};

export type ConversationOfferSnapshot = ConversationOfferSnapshotCandidate & {
  version: number;
  createdAt: Date;
};

type SnapshotRow = QueryResultRow & {
  conversation_id: string;
  version: number;
  product_name: string;
  product_skus: unknown;
  offers: unknown;
  bundles: unknown;
  currency: string;
  source_kind: OfferSnapshotSourceKind;
  source_id: string;
  source_message_id: string | null;
  source_observed_at: Date;
  change_reason: OfferSnapshotChangeReason;
  created_at: Date;
};

export type ConversationOfferSnapshotStore = {
  getCurrent(
    conversationId: string,
    client?: PoolClient,
  ): Promise<ConversationOfferSnapshot | undefined>;
  captureVerified(
    candidate: ConversationOfferSnapshotCandidate,
    client?: PoolClient,
  ): Promise<ConversationOfferSnapshot>;
};

function nonEmpty(value: string, field: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) throw new Error(`offer_snapshot_${field}_required`);
  return normalized;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`offer_snapshot_${field}_invalid`);
  }
  return value;
}

function nonnegative(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`offer_snapshot_${field}_invalid`);
  }
  return value;
}

export function offerSnapshotCandidateFromAdProduct(input: {
  conversationId: string;
  adProduct: AdProductHint;
  sourceKind: OfferSnapshotSourceKind;
  sourceMessageId?: string | null;
  sourceObservedAt: Date;
  changeReason: OfferSnapshotChangeReason;
}): ConversationOfferSnapshotCandidate {
  const conversationId = nonEmpty(input.conversationId, "conversation_id");
  const productName = nonEmpty(input.adProduct.productName, "product_name");
  const productSkus = [...new Set(input.adProduct.skus.map((sku) => nonEmpty(sku, "sku")))];
  const sourceId = nonEmpty(input.adProduct.sourceId, "source_id");
  if (productSkus.length === 0) throw new Error("offer_snapshot_sku_required");
  if (!Number.isFinite(input.sourceObservedAt.getTime())) {
    throw new Error("offer_snapshot_source_observed_at_invalid");
  }

  const offers = input.adProduct.offers.flatMap((offer) =>
    productSkus.map((sku) => ({
      sku,
      quantity: positiveInteger(offer.quantity, "offer_quantity"),
      productPrice: nonnegative(offer.price, "product_price"),
      deliveryPrice: offer.deliveryIncluded ? 0 : null,
      totalPrice: nonnegative(offer.price, "total_price"),
      deliveryIncluded: offer.deliveryIncluded,
    })),
  );
  const bundles = (input.adProduct.bundles ?? []).map((bundle) => ({
    totalPrice: nonnegative(bundle.total, "bundle_total"),
    lines: bundle.lines.map((line) => ({
      sku: nonEmpty(line.sku, "bundle_sku"),
      quantity: positiveInteger(line.quantity, "bundle_quantity"),
      productPrice: nonnegative(line.price, "bundle_price"),
    })),
  }));
  if (offers.length === 0 && bundles.length === 0) {
    throw new Error("offer_snapshot_exact_offer_required");
  }

  return {
    conversationId,
    productName,
    productSkus,
    offers,
    bundles,
    currency: "MDL",
    sourceKind: input.sourceKind,
    sourceId,
    sourceMessageId: input.sourceMessageId?.trim() || null,
    sourceObservedAt: input.sourceObservedAt,
    changeReason: input.changeReason,
  };
}

export function snapshotLinesForAcceptedOffer(
  snapshot: ConversationOfferSnapshot,
  sku: string,
  quantity: number,
  acceptedTotal: number,
): Array<{ sku: string; quantity: number; offerTotal: number }> | undefined {
  const direct = snapshot.offers.find((offer) =>
    offer.sku === sku &&
    offer.quantity === quantity &&
    offer.totalPrice === acceptedTotal,
  );
  if (direct !== undefined) {
    return [{ sku: direct.sku, quantity: direct.quantity, offerTotal: direct.totalPrice }];
  }

  const bundle = snapshot.bundles.find((candidate) =>
    candidate.totalPrice === acceptedTotal &&
    candidate.lines.some((line) => line.sku === sku && line.quantity === quantity),
  );
  return bundle?.lines.map((line) => ({
    sku: line.sku,
    quantity: line.quantity,
    offerTotal: line.productPrice,
  }));
}

export function offerSnapshotAsAdProduct(
  snapshot: ConversationOfferSnapshot,
): AdProductHint {
  const primarySku = snapshot.productSkus[0]!;
  const primaryOffers = snapshot.offers
    .filter((offer) => offer.sku === primarySku)
    .map((offer) => ({
      quantity: offer.quantity,
      price: offer.totalPrice,
      deliveryIncluded: offer.deliveryIncluded,
    }));
  return {
    productName: snapshot.productName,
    skus: snapshot.productSkus,
    shades: {},
    offers: primaryOffers,
    bundles: snapshot.bundles.map((bundle) => ({
      total: bundle.totalPrice,
      lines: bundle.lines.map((line) => ({
        sku: line.sku,
        quantity: line.quantity,
        price: line.productPrice,
      })),
    })),
    sourceId: snapshot.sourceId,
  };
}

function mapSnapshot(row: SnapshotRow): ConversationOfferSnapshot {
  return {
    conversationId: row.conversation_id,
    version: Number(row.version),
    productName: row.product_name,
    productSkus: row.product_skus as string[],
    offers: row.offers as OfferSnapshotOffer[],
    bundles: row.bundles as OfferSnapshotBundle[],
    currency: "MDL",
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    sourceMessageId: row.source_message_id,
    sourceObservedAt: row.source_observed_at,
    changeReason: row.change_reason,
    createdAt: row.created_at,
  };
}

function sameCommercialSnapshot(
  current: ConversationOfferSnapshot,
  candidate: ConversationOfferSnapshotCandidate,
): boolean {
  return current.productName === candidate.productName &&
    JSON.stringify(current.productSkus) === JSON.stringify(candidate.productSkus) &&
    JSON.stringify(current.offers) === JSON.stringify(candidate.offers) &&
    JSON.stringify(current.bundles) === JSON.stringify(candidate.bundles) &&
    current.currency === candidate.currency &&
    current.sourceKind === candidate.sourceKind &&
    current.sourceId === candidate.sourceId;
}

function mayReplaceCurrent(
  current: ConversationOfferSnapshot,
  candidate: ConversationOfferSnapshotCandidate,
): boolean {
  if (candidate.changeReason === "explicit_customer_correction") return true;
  return candidate.changeReason === "verified_new_offer" &&
    candidate.sourceMessageId !== null &&
    candidate.sourceMessageId !== current.sourceMessageId &&
    candidate.sourceObservedAt.getTime() > current.sourceObservedAt.getTime();
}

export function createConversationOfferSnapshotStore(
  pool: Pool,
): ConversationOfferSnapshotStore {
  async function getCurrent(
    conversationId: string,
    queryable: Pick<Pool, "query"> | PoolClient,
  ): Promise<ConversationOfferSnapshot | undefined> {
    const result = await queryable.query<SnapshotRow>(
      `SELECT * FROM conversation_offer_snapshots
       WHERE conversation_id = $1
       ORDER BY version DESC
       LIMIT 1`,
      [conversationId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : mapSnapshot(row);
  }

  async function capture(
    candidate: ConversationOfferSnapshotCandidate,
    client: PoolClient,
  ): Promise<ConversationOfferSnapshot> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [candidate.conversationId]);
    const current = await getCurrent(candidate.conversationId, client);
    if (current !== undefined) {
      if (sameCommercialSnapshot(current, candidate)) return current;
      if (!mayReplaceCurrent(current, candidate)) return current;
    }

    const version = (current?.version ?? 0) + 1;
    const reason = current === undefined ? "initial_verified" : candidate.changeReason;
    const inserted = await client.query<SnapshotRow>(
      `INSERT INTO conversation_offer_snapshots
         (conversation_id, version, product_name, product_skus, offers, bundles,
          currency, source_kind, source_id, source_message_id, source_observed_at,
          change_reason)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb,
               $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        candidate.conversationId,
        version,
        candidate.productName,
        JSON.stringify(candidate.productSkus),
        JSON.stringify(candidate.offers),
        JSON.stringify(candidate.bundles),
        candidate.currency,
        candidate.sourceKind,
        candidate.sourceId,
        candidate.sourceMessageId,
        candidate.sourceObservedAt,
        reason,
      ],
    );
    const row = inserted.rows[0];
    if (row === undefined) throw new Error("offer_snapshot_insert_failed");
    return mapSnapshot(row);
  }

  return {
    async getCurrent(conversationId, client) {
      return getCurrent(conversationId, client ?? pool);
    },
    async captureVerified(candidate, client) {
      if (client !== undefined) return capture(candidate, client);
      const transactionClient = await pool.connect();
      try {
        await transactionClient.query("BEGIN");
        const saved = await capture(candidate, transactionClient);
        await transactionClient.query("COMMIT");
        return saved;
      } catch (error) {
        await transactionClient.query("ROLLBACK");
        throw error;
      } finally {
        transactionClient.release();
      }
    },
  };
}
