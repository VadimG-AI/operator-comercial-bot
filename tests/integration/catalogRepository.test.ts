import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import type { RuntimeKnowledge } from "../../src/ai/runtimeKnowledge.js";
import { createCatalogRepository } from "../../src/db/catalogRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";
import type { Pool } from "pg";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const repository = createCatalogRepository(pool);

function knowledge(
  sku: string,
  overrides: {
    product?: Partial<RuntimeKnowledge["products"][number]>;
    offer?: Partial<RuntimeKnowledge["offers"][number]>;
  } = {},
): RuntimeKnowledge {
  return {
    products: [
      {
        sku,
        name: "Catalog test product",
        status: "active",
        sourceId: "approved-product-fixture",
        ...overrides.product,
      },
    ],
    offers: [
      {
        sku,
        quantity: 1,
        price: 125,
        deliveryIncluded: false,
        status: "active",
        sourceId: "approved-offer-fixture",
        ...overrides.offer,
      },
    ],
    rules: [],
    adRoutes: [],
  };
}

function testSku(): string {
  return `CATALOG-TEST-${randomUUID()}`;
}

describe("approved catalog input validation", () => {
  test("rejects conflicting offers before connecting, independent of input order", async () => {
    const sku = testSku();
    const connect = vi.fn().mockRejectedValue(new Error("unexpected_database_connection"));
    const inputValidator = createCatalogRepository({ connect } as unknown as Pool);
    const base = knowledge(sku);
    const approvedOffer = base.offers[0]!;
    const conflictingOffers = [
      { ...approvedOffer, price: 125, sourceId: "approved-price-source" },
      { ...approvedOffer, price: 150, sourceId: "conflicting-price-source" },
    ];

    for (const offers of [conflictingOffers, [...conflictingOffers].reverse()]) {
      await expect(
        inputValidator.sync({ ...base, offers }),
      ).rejects.toThrow(`conflicting_catalog_offer:${sku}:1`);
    }

    expect(connect).not.toHaveBeenCalled();
  });
});

describe("approved catalog repository", () => {
  beforeAll(async () => {
    await runMigrations(pool);
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  test("persists valid products and offers", async () => {
    const sku = testSku();

    await repository.sync(knowledge(sku));

    const result = await pool.query<{
      sku: string;
      name: string;
      product_status: string;
      product_source_id: string;
      quantity: number;
      price: string;
      delivery_included: boolean;
      offer_status: string;
      offer_source_id: string;
      product_created_at: Date;
      product_updated_at: Date;
      offer_created_at: Date;
      offer_updated_at: Date;
    }>(
      `SELECT p.sku, p.name, p.status AS product_status,
              p.source_id AS product_source_id,
              o.quantity, o.price::text, o.delivery_included,
              o.status AS offer_status, o.source_id AS offer_source_id,
              p.created_at AS product_created_at, p.updated_at AS product_updated_at,
              o.created_at AS offer_created_at, o.updated_at AS offer_updated_at
       FROM products p
       JOIN product_offers o ON o.sku = p.sku
       WHERE p.sku = $1`,
      [sku],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      sku,
      name: "Catalog test product",
      product_status: "active",
      product_source_id: "approved-product-fixture",
      quantity: 1,
      price: "125.00",
      delivery_included: false,
      offer_status: "active",
      offer_source_id: "approved-offer-fixture",
    });
    expect(result.rows[0]?.product_created_at).toBeInstanceOf(Date);
    expect(result.rows[0]?.product_updated_at).toBeInstanceOf(Date);
    expect(result.rows[0]?.offer_created_at).toBeInstanceOf(Date);
    expect(result.rows[0]?.offer_updated_at).toBeInstanceOf(Date);
  });

  test("enforces unique product SKU and unique SKU plus offer quantity", async () => {
    const sku = testSku();
    await repository.sync(knowledge(sku));

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES (NULL, 2, 150, false, 'active', 'required-source')`,
      ),
    ).rejects.toMatchObject({ code: "23502" });

    await expect(
      pool.query(
        `INSERT INTO products (sku, name, status, source_id)
         VALUES ($1, 'Duplicate product', 'active', 'duplicate-source')`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23505" });

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 1, 150, false, 'active', 'duplicate-source')`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  test("requires product and offer SKU, name, and source IDs", async () => {
    const missingProductFields = [
      { sku: null, name: "Required name", sourceId: "required-source" },
      { sku: testSku(), name: null, sourceId: "required-source" },
      { sku: testSku(), name: "Required name", sourceId: null },
    ];

    for (const product of missingProductFields) {
      await expect(
        pool.query(
          `INSERT INTO products (sku, name, status, source_id)
           VALUES ($1, $2, 'active', $3)`,
          [product.sku, product.name, product.sourceId],
        ),
      ).rejects.toMatchObject({ code: "23502" });
    }

    const sku = testSku();
    await repository.sync(knowledge(sku));

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 2, 150, false, 'active', NULL)`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23502" });
  });

  test("requires positive offer quantity and non-negative price", async () => {
    const sku = testSku();
    await repository.sync(knowledge(sku));

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 0, 150, false, 'active', 'quantity-test')`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 2, -0.01, false, 'active', 'price-test')`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("requires every offer to reference an existing product", async () => {
    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 1, 100, false, 'active', 'orphan-test')`,
        [testSku()],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  test("sync is idempotent, updates approved data, and accepts only active/inactive statuses", async () => {
    const sku = testSku();

    await repository.sync(knowledge(sku));
    await repository.sync(
      knowledge(sku, {
        product: {
          name: "Updated approved product",
          status: "inactive",
          sourceId: "updated-product-source",
        },
        offer: {
          quantity: 1,
          price: 199.5,
          deliveryIncluded: true,
          status: "inactive",
          sourceId: "updated-offer-source",
        },
      }),
    );

    const result = await pool.query<{
      product_count: string;
      offer_count: string;
      name: string;
      product_status: string;
      product_source_id: string;
      quantity: number;
      price: string;
      delivery_included: boolean;
      offer_status: string;
      offer_source_id: string;
    }>(
      `SELECT (SELECT count(*) FROM products WHERE sku = $1)::text AS product_count,
              (SELECT count(*) FROM product_offers WHERE sku = $1)::text AS offer_count,
              p.name, p.status AS product_status, p.source_id AS product_source_id,
              o.quantity, o.price::text, o.delivery_included,
              o.status AS offer_status, o.source_id AS offer_source_id
       FROM products p
       JOIN product_offers o ON o.sku = p.sku
       WHERE p.sku = $1`,
      [sku],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      product_count: "1",
      offer_count: "1",
      name: "Updated approved product",
      product_status: "inactive",
      product_source_id: "updated-product-source",
      quantity: 1,
      price: "199.50",
      delivery_included: true,
      offer_status: "inactive",
      offer_source_id: "updated-offer-source",
    });

    await expect(
      pool.query(
        `INSERT INTO products (sku, name, status, source_id)
         VALUES ($1, 'Invalid status', 'paused', 'status-test')`,
        [testSku()],
      ),
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      pool.query(
        `INSERT INTO product_offers
           (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, 2, 150, false, 'pending', 'status-test')`,
        [sku],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  test("rolls back product and offer updates and inserts when a later offer is invalid", async () => {
    const existingSku = testSku();
    const newSku = testSku();
    const missingProductSku = testSku();
    const original = knowledge(existingSku);
    await repository.sync(original);

    const failingSync: RuntimeKnowledge = {
      products: [
        { ...original.products[0]!, name: "Uncommitted product update" },
        {
          sku: newSku,
          name: "Uncommitted new product",
          status: "active",
          sourceId: "rollback-new-product-source",
        },
      ],
      offers: [
        { ...original.offers[0]!, price: 999, sourceId: "rollback-update-source" },
        {
          sku: newSku,
          quantity: 1,
          price: 75,
          deliveryIncluded: false,
          status: "active",
          sourceId: "rollback-new-offer-source",
        },
        {
          sku: missingProductSku,
          quantity: 1,
          price: 50,
          deliveryIncluded: false,
          status: "active",
          sourceId: "rollback-invalid-offer-source",
        },
      ],
      rules: [],
      adRoutes: [],
    };

    await expect(repository.sync(failingSync)).rejects.toMatchObject({
      code: "23503",
    });

    const result = await pool.query<{
      product_name: string;
      product_status: string;
      product_source_id: string;
      offer_price: string;
      delivery_included: boolean;
      offer_status: string;
      offer_source_id: string;
      new_product_count: string;
      new_sku_offer_count: string;
      invalid_offer_count: string;
    }>(
      `SELECT p.name AS product_name,
              p.status AS product_status,
              p.source_id AS product_source_id,
              o.price::text AS offer_price,
              o.delivery_included,
              o.status AS offer_status,
              o.source_id AS offer_source_id,
              (SELECT count(*) FROM products WHERE sku = $2)::text AS new_product_count,
              (SELECT count(*) FROM product_offers WHERE sku = $2)::text AS new_sku_offer_count,
              (SELECT count(*) FROM product_offers WHERE sku = $3)::text AS invalid_offer_count
       FROM products p
       JOIN product_offers o ON o.sku = p.sku
       WHERE p.sku = $1 AND o.quantity = 1`,
      [existingSku, newSku, missingProductSku],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      product_name: "Catalog test product",
      product_status: "active",
      product_source_id: "approved-product-fixture",
      offer_price: "125.00",
      delivery_included: false,
      offer_status: "active",
      offer_source_id: "approved-offer-fixture",
      new_product_count: "0",
      new_sku_offer_count: "0",
      invalid_offer_count: "0",
    });
  });
});
