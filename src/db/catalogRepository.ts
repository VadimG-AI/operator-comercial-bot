import type { Pool } from "pg";

import type { RuntimeKnowledge } from "../ai/runtimeKnowledge.js";

export type CatalogRepository = {
  sync(knowledge: RuntimeKnowledge): Promise<void>;
};

function assertNoConflictingOffers(
  offers: RuntimeKnowledge["offers"],
): void {
  const offersByKey = new Map<
    string,
    RuntimeKnowledge["offers"][number]
  >();

  for (const offer of offers) {
    const key = JSON.stringify([offer.sku, offer.quantity]);
    const existing = offersByKey.get(key);
    if (existing === undefined) {
      offersByKey.set(key, offer);
      continue;
    }

    if (
      existing.price !== offer.price ||
      existing.deliveryIncluded !== offer.deliveryIncluded ||
      existing.status !== offer.status ||
      existing.sourceId !== offer.sourceId
    ) {
      throw new Error(
        `conflicting_catalog_offer:${offer.sku}:${offer.quantity}`,
      );
    }
  }
}

export function createCatalogRepository(pool: Pool): CatalogRepository {
  return {
    async sync(knowledge) {
      assertNoConflictingOffers(knowledge.offers);
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        for (const product of knowledge.products) {
          await client.query(
            `INSERT INTO products (sku, name, status, source_id)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (sku) DO UPDATE
             SET name = EXCLUDED.name,
                 status = EXCLUDED.status,
                 source_id = EXCLUDED.source_id,
                 updated_at = now()`,
            [product.sku, product.name, product.status, product.sourceId],
          );
        }

        for (const offer of knowledge.offers) {
          await client.query(
            `INSERT INTO product_offers
               (sku, quantity, price, delivery_included, status, source_id)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (sku, quantity) DO UPDATE
             SET price = EXCLUDED.price,
                 delivery_included = EXCLUDED.delivery_included,
                 status = EXCLUDED.status,
                 source_id = EXCLUDED.source_id,
                 updated_at = now()`,
            [
              offer.sku,
              offer.quantity,
              offer.price,
              offer.deliveryIncluded,
              offer.status,
              offer.sourceId,
            ],
          );
        }

        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
