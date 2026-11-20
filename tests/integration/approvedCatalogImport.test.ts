import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { loadRuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import { createCatalogRepository } from "../../src/db/catalogRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const pool = createPool(
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller",
);
const repository = createCatalogRepository(pool);

type ProductRow = {
  sku: string;
  name: string;
  status: string;
  source_id: string;
};

type OfferRow = {
  sku: string;
  quantity: number;
  price: string;
  delivery_included: boolean;
  status: string;
  source_id: string;
};

async function databaseSnapshot(): Promise<{
  products: ProductRow[];
  offers: Array<Omit<OfferRow, "price"> & { price: number }>;
  productCount: number;
  offerCount: number;
  offersWithoutProduct: number;
}> {
  const [products, offers, counts] = await Promise.all([
    pool.query<ProductRow>(
      `SELECT sku, name, status, source_id
       FROM products
       ORDER BY sku`,
    ),
    pool.query<OfferRow>(
      `SELECT sku, quantity, price::text, delivery_included, status, source_id
       FROM product_offers
       ORDER BY sku, quantity`,
    ),
    pool.query<{
      products: number;
      offers: number;
      offers_without_product: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM products) AS products,
         (SELECT count(*)::int FROM product_offers) AS offers,
         (SELECT count(*)::int
          FROM product_offers AS offer
          LEFT JOIN products AS product ON product.sku = offer.sku
          WHERE product.sku IS NULL) AS offers_without_product`,
    ),
  ]);

  return {
    products: products.rows,
    offers: offers.rows.map((row) => ({ ...row, price: Number(row.price) })),
    productCount: counts.rows[0]!.products,
    offerCount: counts.rows[0]!.offers,
    offersWithoutProduct: counts.rows[0]!.offers_without_product,
  };
}

describe("approved B02 catalog import", () => {
  beforeAll(async () => {
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  test("persists every approved product and offer exactly and reruns idempotently", async () => {
    await pool.query(
      `TRUNCATE TABLE inventory_change_history, inventory_movements,
       inventory_balances, product_offers, products`,
    );

    const knowledge = loadRuntimeKnowledge(process.cwd());
    expect(knowledge.products).not.toHaveLength(0);
    expect(knowledge.offers).not.toHaveLength(0);

    await repository.sync(knowledge);
    const firstSnapshot = await databaseSnapshot();

    const expectedProducts = knowledge.products
      .map(({ sku, name, status, sourceId }) => ({
        sku,
        name,
        status,
        source_id: sourceId,
      }))
      .sort((left, right) => left.sku.localeCompare(right.sku));
    const expectedOffers = knowledge.offers
      .map(({ sku, quantity, price, deliveryIncluded, status, sourceId }) => ({
        sku,
        quantity,
        price,
        delivery_included: deliveryIncluded,
        status,
        source_id: sourceId,
      }))
      .sort(
        (left, right) =>
          left.sku.localeCompare(right.sku) || left.quantity - right.quantity,
      );

    expect(firstSnapshot.productCount).toBe(knowledge.products.length);
    expect(firstSnapshot.offerCount).toBe(knowledge.offers.length);
    expect(firstSnapshot.offersWithoutProduct).toBe(0);
    expect(firstSnapshot.products).toEqual(expectedProducts);
    expect(firstSnapshot.offers).toEqual(expectedOffers);

    await repository.sync(knowledge);
    const secondSnapshot = await databaseSnapshot();
    expect(secondSnapshot).toEqual(firstSnapshot);
  });
});
