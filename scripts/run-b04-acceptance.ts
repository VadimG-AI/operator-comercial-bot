// Recepția B04: bază locală nouă, migrații, setul anonimizat încărcat de două ori, integritate.
// Nu atinge staging sau producția: refuză orice URL care nu e local.
import { readFileSync, writeFileSync } from "node:fs";

import { Pool } from "pg";

import { runDataCoreIntegrity } from "../src/db/dataCoreIntegrity.js";
import {
  LEGACY_ORDER_SOURCE,
  importLegacyOrders,
  type LegacyOrderInput,
} from "../src/db/legacyOrderImport.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";

const adminUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";
const outputPath = process.argv[2] ?? "output/b04-data-core-acceptance-20261031.json";

// Pentru staging: baza `b04_acceptance` e creată separat pe server și se ajunge la ea prin tunel SSH.
const targetUrl = process.env.B04_TARGET_URL;

if (!/@(127\.0\.0\.1|localhost)[:/]/.test(targetUrl ?? adminUrl)) {
  throw new Error("b04_acceptance_local_only");
}
if (targetUrl !== undefined && !targetUrl.endsWith("/b04_acceptance")) {
  throw new Error("b04_acceptance_wrong_database");
}

const databaseName = "b04_acceptance";
const admin = new Pool({ connectionString: adminUrl });
if (targetUrl === undefined) {
  await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
  await admin.query(`CREATE DATABASE ${databaseName}`);
}

const pool = createPool(
  targetUrl ?? adminUrl.replace(/\/[^/]+$/, `/${databaseName}`),
);
try {
  await runMigrations(pool);
  const set = JSON.parse(
    readFileSync("fixtures/orders/b04-acceptance-set.json", "utf8"),
  ) as { orders: LegacyOrderInput[] };

  const catalog = JSON.parse(
    readFileSync("fixtures/catalog/products.json", "utf8"),
  ) as {
    products: { sku: string; name: string; status: string; sourceId: string }[];
  };
  for (const product of catalog.products) {
    await pool.query(
      `INSERT INTO products (sku, name, status, source_id) VALUES ($1, $2, $3, $4)`,
      [product.sku, product.name, product.status, product.sourceId],
    );
  }

  const firstRun = await importLegacyOrders(pool, set.orders);
  const secondRun = await importLegacyOrders(pool, set.orders);
  const integrity = await runDataCoreIntegrity(pool);
  const counts = await pool.query(
    `SELECT (SELECT count(*)::int FROM orders WHERE source = $1) AS orders,
            (SELECT count(*)::int FROM order_lines) AS lines,
            (SELECT sum(total_amount)::text FROM orders WHERE source = $1) AS total,
            (SELECT count(*)::int FROM contacts) AS contacts,
            (SELECT count(*)::int FROM order_status_events) AS status_events,
            (SELECT count(*)::int FROM deliveries) AS deliveries,
            (SELECT count(*)::int FROM payments) AS payments,
            (SELECT count(*)::int FROM inventory_movements) AS movements`,
    [LEGACY_ORDER_SOURCE],
  );
  const statuses = await pool.query(
    `SELECT status, legacy_status, count(*)::int AS orders
     FROM orders GROUP BY status, legacy_status ORDER BY status`,
  );
  const report = {
    firstRun,
    secondRun,
    counts: counts.rows[0],
    statuses: statuses.rows,
    integrity,
  };
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
} finally {
  await pool.end();
  if (targetUrl === undefined) {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
  }
  await admin.end();
}
