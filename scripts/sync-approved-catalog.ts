import { loadRuntimeKnowledge } from "../src/ai/runtimeKnowledge.js";
import { createCatalogRepository } from "../src/db/catalogRepository.js";
import { runMigrations } from "../src/db/migrate.js";
import { createPool } from "../src/db/pool.js";

function requiredLocalDatabaseUrl(): string {
  const databaseUrl = process.env.CATALOG_DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl.trim() === "") {
    throw new Error("catalog_database_url_required");
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    throw new Error("catalog_database_url_invalid");
  }

  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
  if (
    !["postgres:", "postgresql:"].includes(parsedUrl.protocol) ||
    !localHosts.has(parsedUrl.hostname)
  ) {
    throw new Error("catalog_database_must_be_local_postgresql");
  }

  return databaseUrl;
}

async function syncApprovedCatalog(databaseUrl: string): Promise<{
  products: number;
  offers: number;
  activeProducts: number;
  activeOffers: number;
}> {
  const pool = createPool(databaseUrl);

  try {
    await runMigrations(pool);
    const knowledge = loadRuntimeKnowledge(process.cwd());
    await createCatalogRepository(pool).sync(knowledge);

    const result = await pool.query<{
      products: number;
      offers: number;
      active_products: number;
      active_offers: number;
    }>(
      `SELECT
         (SELECT count(*)::int FROM products) AS products,
         (SELECT count(*)::int FROM product_offers) AS offers,
         (SELECT count(*)::int FROM products WHERE status = 'active') AS active_products,
         (SELECT count(*)::int FROM product_offers WHERE status = 'active') AS active_offers`,
    );
    const counts = result.rows[0];
    if (counts === undefined) {
      throw new Error("catalog_counts_unavailable");
    }

    return {
      products: counts.products,
      offers: counts.offers,
      activeProducts: counts.active_products,
      activeOffers: counts.active_offers,
    };
  } finally {
    await pool.end();
  }
}

async function main(): Promise<void> {
  try {
    const result = await syncApprovedCatalog(requiredLocalDatabaseUrl());
    console.log(JSON.stringify(result));
  } catch {
    process.exitCode = 1;
    console.error(JSON.stringify({ error: "approved_catalog_sync_failed" }));
  }
}

await main();
