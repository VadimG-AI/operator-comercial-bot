/**
 * Date sintetice și ajutoare pentru testele statusurilor din CRM (B05 pas 5): comenzi puse direct în baza de date,
 * rândul lor în foaia falsă și sesiuni HTTP. Nicio cerere nu iese din proces; niciun nume sau telefon real.
 */
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import type { CrmOrderUser } from "../../src/crm/orderCreation.js";
import type { CrmPage } from "../../src/crm/permissions.js";
import { ENV_OWNER, passwordOf } from "./crmTestDb.js";
import { crmDataRow, type FakeCell } from "./fakeCrmSheets.js";

/** Date personale sintetice: testele verifică că nu ajung în jurnal, coadă, excepții sau mesajele buclei. */
export const STATUS_TEST_PERSONAL = {
  name: "Nume Personal Status",
  phone: "+37369777888",
  address: "Str. Personală Status 5",
} as const;

export const user = (overrides: Partial<CrmOrderUser> = {}): CrmOrderUser => ({
  id: "11111111-1111-4111-8111-111111111111",
  username: "Manager",
  role: "operator",
  page: "Skin Look",
  active: true,
  ...overrides,
});
export const OPERATOR_SKIN = user();
export const OPERATOR_ONLINE = user({ id: "22222222-2222-4222-8222-222222222222", username: "diana", page: "Online" });
export const CALLER = user({ id: "33333333-3333-4333-8333-333333333333", username: "Operator", role: "caller", page: null });
export const LOGISTICS = user({ id: "55555555-5555-4555-8555-555555555555", username: "victor", role: "logistics", page: null });
export const CONTENT = user({ id: "66666666-6666-4666-8666-666666666666", username: "doina", role: "content", page: null });
export const ACCOUNTING = user({ id: "77777777-7777-4777-8777-777777777777", username: "contabil", role: "accounting", page: null });
export const OWNER = user({ id: "44444444-4444-4444-8444-444444444444", username: "owner-db", role: "owner", page: null });
export const ENV_OWNER_USER = user({ id: "env-owner", username: "Owner-env", role: "owner", page: null });

export interface SeedStatusOrder {
  page?: CrmPage | null;
  /** `orders.status`; implicit `pre_order`. */
  status?: string;
  /** `orders.legacy_status`; implicit `1. Precomanda`; `null` = comandă fără status din foaie. */
  legacyStatus?: string | null;
  /** ID-ul din foaie (S… / D…); `null` = comandă care nu e legată de un rând CRM. Implicit unul nou. */
  crmId?: string | null;
  /** Rândurile din foaie (în dovada importului). */
  rows?: number[];
  /** `orders.source`; implicit `crm_skin` / `crm_online`, după pagină. */
  source?: string;
  sourceOrderId?: string | null;
  createdByType?: string;
}

let sequence = 0;

/** O comandă cu o linie, ca după import; întoarce ID-ul intern și ID-ul din foaie. */
export async function seedStatusOrder(pool: Pool, spec: SeedStatusOrder = {}): Promise<{ id: string; crmId: string | null }> {
  sequence += 1;
  const page = spec.page === undefined ? "Skin Look" : spec.page;
  const crmId = spec.crmId === undefined ? `${page === "Online" ? "D" : "S"}${9000 + sequence}` : spec.crmId;
  const source = spec.source ?? (page === "Online" ? "crm_online" : "crm_skin");
  const sourceOrderId = spec.sourceOrderId === undefined ? crmId : spec.sourceOrderId;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO orders
       (source, source_order_id, status, legacy_status, customer_name, customer_phone, delivery_address, page, channel,
        created_by_type, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'F', $9, '2026-11-10T09:00:00.000Z')
     RETURNING id`,
    [
      source,
      sourceOrderId,
      spec.status ?? "pre_order",
      spec.legacyStatus === undefined ? "1. Precomanda" : spec.legacyStatus,
      STATUS_TEST_PERSONAL.name,
      STATUS_TEST_PERSONAL.phone,
      STATUS_TEST_PERSONAL.address,
      page,
      spec.createdByType ?? "legacy",
    ],
  );
  const id = inserted.rows[0]!.id;
  await pool.query(
    `INSERT INTO order_lines (order_id, line_no, sku, product_name, quantity, unit_price) VALUES ($1, 1, 'SD40985', 'Crema Avocado', 1, 270)`,
    [id],
  );
  if (crmId !== null) {
    await pool.query(
      `INSERT INTO legacy_import_records (source, source_order_id, order_id, source_fingerprint, raw)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [
        page === "Online" ? "crm_online" : "crm_skin",
        crmId,
        id,
        `fingerprint-${crmId}`,
        JSON.stringify({ crm: page === "Online" ? "online" : "skin", rows: (spec.rows ?? [2]).map((row) => ({ row, cells: [] })) }),
      ],
    );
  }
  return { id, crmId };
}

/** Un rând de comandă în foaia falsă: ID, status în coloana L, eventual `External key` (coloana T). */
export function sheetRow(id: string, status = "1. Precomanda", externalKey = ""): FakeCell[] {
  const row = crmDataRow(id);
  row[11] = status;
  row[19] = externalKey;
  return row;
}

/** Valoarea din coloana `Statut` (L) a unui rând din foaia falsă, ca text. */
export function statusCell(snapshot: string[][], rowNumber: number): string | undefined {
  return snapshot[rowNumber - 1]?.[11];
}

/* ------------------------------------------------------------------------------------------------
 * Sesiuni HTTP (ca în testele rutelor CRM)
 * ---------------------------------------------------------------------------------------------- */

export type Session = { cookie: string; token: string };

export function httpHelpers(app: FastifyInstance) {
  async function login(username: string, password: string): Promise<{ status: number; session: Session }> {
    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const cookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
    const token = csrf.json<{ csrfToken: string }>().csrfToken;
    const response = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { cookie, "x-csrf-token": token },
      payload: { username, password },
    });
    if (response.statusCode !== 200) return { status: response.statusCode, session: { cookie, token } };
    const sessionCookie = String(response.headers["set-cookie"]).split(";", 1)[0]!;
    const fresh = await app.inject({ method: "GET", url: "/auth/csrf", headers: { cookie: sessionCookie } });
    return {
      status: 200,
      session: {
        cookie: fresh.headers["set-cookie"] === undefined ? sessionCookie : String(fresh.headers["set-cookie"]).split(";", 1)[0]!,
        token: fresh.json<{ csrfToken: string }>().csrfToken,
      },
    };
  }

  const sessions = new Map<string, Session>();

  async function sessionOf(username: string): Promise<Session> {
    const cached = sessions.get(username);
    if (cached !== undefined) return cached;
    const result = await login(username, username === ENV_OWNER.username ? ENV_OWNER.password : passwordOf(username));
    if (result.status !== 200) throw new Error(`login_failed:${username}:${result.status}`);
    sessions.set(username, result.session);
    return result.session;
  }

  const get = (url: string, session?: Session) =>
    app.inject({ method: "GET", url, ...(session === undefined ? {} : { headers: { cookie: session.cookie } }) });

  const post = (url: string, session: Session | undefined, payload: unknown) =>
    app.inject({
      method: "POST",
      url,
      headers: session === undefined ? {} : { cookie: session.cookie, "x-csrf-token": session.token },
      payload: payload as object,
    });

  return { login, sessionOf, get, post, forget: (username: string) => sessions.delete(username) };
}
