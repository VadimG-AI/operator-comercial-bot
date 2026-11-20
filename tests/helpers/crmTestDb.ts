/**
 * Baze de date și date sintetice pentru testele formularului „Comandă nouă” (B05 pas 3).
 * Fiecare fișier de test își creează propria bază în PostgreSQL-ul local (TEST_DATABASE_URL), ca testele să nu
 * atingă tabelele celorlalte.
 */
import argon2 from "argon2";
import { Pool } from "pg";

import type { CrmPage, CrmRole } from "../../src/crm/permissions.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const adminUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

export interface TestDatabase {
  pool: Pool;
  drop(): Promise<void>;
}

export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const admin = new Pool({ connectionString: adminUrl });
  const name = `crm_form_${process.pid}_${label}`;
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = createPool(adminUrl.replace(/\/[^/]+$/, `/${name}`));
  await runMigrations(pool);
  return {
    pool,
    async drop() {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name}`);
      await admin.end();
    },
  };
}

/** Catalogul sintetic: ofertele sunt totaluri pe cantitate, ca în `product_offers`. */
export const TEST_CATALOG = {
  avocado: { sku: "SD40985", name: "Crema Avocado", offers: [[1, 270], [2, 470], [3, 590]] },
  dragon: { sku: "SD80939", name: "Crema dragon", offers: [[1, 289], [2, 490], [3, 620]] },
  /** Un singur preț: peste 1 bucată se aplică prețul unitar. */
  singleOffer: { sku: "ONE-1", name: "Produs cu o singură ofertă", offers: [[1, 100]] },
} as const;

export async function seedCatalog(pool: Pool): Promise<void> {
  for (const product of Object.values(TEST_CATALOG)) {
    await pool.query(`INSERT INTO products (sku, name, status, source_id) VALUES ($1, $2, 'active', 'test')`, [
      product.sku,
      product.name,
    ]);
    for (const [quantity, price] of product.offers) {
      await pool.query(
        `INSERT INTO product_offers (sku, quantity, price, delivery_included, status, source_id)
         VALUES ($1, $2, $3, $4, 'active', 'test')`,
        [product.sku, quantity, price, quantity > 1],
      );
    }
  }
  // Un produs inactiv (cu oferte) și unul activ fără nicio ofertă: niciunul nu se poate comanda.
  await pool.query(`INSERT INTO products (sku, name, status, source_id) VALUES ('INACT-1', 'Produs inactiv', 'inactive', 'test')`);
  await pool.query(
    `INSERT INTO product_offers (sku, quantity, price, delivery_included, status, source_id)
     VALUES ('INACT-1', 1, 50, false, 'active', 'test')`,
  );
  await pool.query(`INSERT INTO products (sku, name, status, source_id) VALUES ('NOOFFER-1', 'Produs fără ofertă', 'active', 'test')`);
}

export interface TestAccount {
  username: string;
  displayName: string;
  role: CrmRole;
  page: CrmPage | null;
}

/** Câte un cont pentru fiecare rol; operatorul există pe ambele pagini. */
export const TEST_ACCOUNTS: readonly TestAccount[] = [
  { username: "owner-db", displayName: "Owner din baza de date", role: "owner", page: null },
  { username: "Manager", displayName: "Manager", role: "operator", page: "Skin Look" },
  { username: "diana", displayName: "Diana", role: "operator", page: "Online" },
  { username: "Operator", displayName: "Operator", role: "caller", page: null },
  { username: "victor", displayName: "Victor", role: "logistics", page: null },
  { username: "doina", displayName: "Doina", role: "content", page: null },
  { username: "contabil", displayName: "Contabilitate", role: "accounting", page: null },
];

export const ENV_OWNER = { username: "Owner-env", password: "parola-owner-env-12345" };

export const passwordOf = (username: string): string => `parola-${username}-12345`;

/** Parametri argon2 ieftini: fixture-urile nu testează hash-ul în sine. */
const FAST_HASH = { memoryCost: 1024, timeCost: 2, parallelism: 1 } as const;

export async function insertAccounts(pool: Pool): Promise<void> {
  for (const account of TEST_ACCOUNTS) {
    await pool.query(
      `INSERT INTO crm_users (username, display_name, role, page, password_hash)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        account.username,
        account.displayName,
        account.role,
        account.page,
        await argon2.hash(passwordOf(account.username), FAST_HASH),
      ],
    );
  }
}

export const hashEnvOwnerPassword = (): Promise<string> => argon2.hash(ENV_OWNER.password, FAST_HASH);
