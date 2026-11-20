import { randomUUID } from "node:crypto";

import type { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import {
  CrmStatusError,
  changeOrderStatus,
  type ChangeStatusDependencies,
  type ChangeStatusResult,
} from "../../src/crm/orderStatusService.js";
import { CRM_STATUS_AUDIT_ACTION, STATUS_ACTIONS, STATUS_ACTION_DEFINITIONS, type StatusAction } from "../../src/crm/orderStatusActions.js";
import type { CrmOrderUser } from "../../src/crm/orderCreation.js";
import type { CrmPage } from "../../src/crm/permissions.js";
import { createTestDatabase, type TestDatabase } from "../helpers/crmTestDb.js";
import {
  ACCOUNTING,
  CALLER,
  CONTENT,
  ENV_OWNER_USER,
  LOGISTICS,
  OPERATOR_ONLINE,
  OPERATOR_SKIN,
  OWNER,
  STATUS_TEST_PERSONAL,
  seedStatusOrder,
  user,
} from "../helpers/crmStatusFixtures.js";

let database: TestDatabase;
let pool: Pool;
/** Paginile pe care „foaia nu e configurată” în testul curent. */
const unconfigured = new Set<CrmPage>();

const deps = (): ChangeStatusDependencies => ({ pool, sheetConfigured: (page) => !unconfigured.has(page) });

const change = (who: CrmOrderUser, orderId: string, action: StatusAction | string, key: string = randomUUID()): Promise<ChangeStatusResult> =>
  changeOrderStatus(deps(), who, orderId, { action, idempotencyKey: key });

async function expectError(promise: Promise<unknown>, kind: CrmStatusError["kind"], reason?: string): Promise<CrmStatusError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(CrmStatusError);
  expect((error as CrmStatusError).kind).toBe(kind);
  if (reason !== undefined) expect((error as CrmStatusError).reason).toBe(reason);
  return error as CrmStatusError;
}

async function orderOf(id: string) {
  return (await pool.query<{ status: string; legacy_status: string | null }>(`SELECT status, legacy_status FROM orders WHERE id = $1`, [id])).rows[0]!;
}

async function queueOf(orderId: string) {
  return (
    await pool.query<{
      id: string;
      page: string;
      from_legacy_status: string;
      to_legacy_status: string;
      actor_id: string;
      idempotency_key: string;
      status: string;
      attempts: number;
      last_error: string | null;
    }>(`SELECT * FROM crm_status_sheet_writes WHERE order_id = $1 ORDER BY created_at, id`, [orderId])
  ).rows;
}

async function auditOf(orderId: string) {
  return (
    await pool.query<{ action: string; actor_type: string; actor_id: string | null; details: Record<string, unknown> }>(
      `SELECT action, actor_type, actor_id, details FROM audit_log
       WHERE entity_type = 'order' AND entity_id = $1 AND action = $2 ORDER BY created_at, id`,
      [orderId, CRM_STATUS_AUDIT_ACTION],
    )
  ).rows;
}

async function statusEventsOf(orderId: string) {
  return (
    await pool.query<{ old_status: string | null; new_status: string }>(
      `SELECT old_status, new_status FROM order_status_events WHERE order_id = $1 ORDER BY id`,
      [orderId],
    )
  ).rows;
}

async function snapshotOfTables() {
  const result = await pool.query(
    `SELECT (SELECT count(*)::int FROM orders) AS orders,
            (SELECT count(*)::int FROM crm_status_sheet_writes) AS queue,
            (SELECT count(*)::int FROM audit_log) AS audit,
            (SELECT count(*)::int FROM order_status_events) AS events`,
  );
  return result.rows[0] as Record<string, number>;
}

beforeAll(async () => {
  database = await createTestDatabase("status_service");
  pool = database.pool;
}, 60_000);

afterAll(async () => {
  await database.drop();
}, 60_000);

beforeEach(async () => {
  await pool.query("TRUNCATE TABLE orders, contacts, audit_log, exceptions CASCADE");
  unconfigured.clear();
});

describe("schimbarea statusului: Data Core, istoric, jurnal și coadă", () => {
  test("operatorul pune comanda în așteptare: status, valoarea din foaie, eveniment, audit fără date personale, rând în coadă", async () => {
    const { id } = await seedStatusOrder(pool);

    const result = await change(OPERATOR_SKIN, id, "on_hold");

    expect(result).toMatchObject({
      changed: true,
      orderId: id,
      action: "on_hold",
      status: "on_hold",
      legacyStatus: "16. In asteptare",
      statusLabel: "În așteptare",
      sync: { state: "pending" },
    });
    expect(result.message).toContain("„În așteptare”");
    expect(result.message).toContain("foaia CRM Skin Look");
    expect(result.message).toContain("~1 minut");

    expect(await orderOf(id)).toEqual({ status: "on_hold", legacy_status: "16. In asteptare" });
    expect(await statusEventsOf(id)).toEqual([
      { old_status: null, new_status: "pre_order" },
      { old_status: "pre_order", new_status: "on_hold" },
    ]);

    const audit = await auditOf(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "crm_order_status_changed", actor_type: "human", actor_id: "Manager" });
    expect(audit[0]!.details).toMatchObject({
      action: "on_hold",
      fromStatus: "pre_order",
      toStatus: "on_hold",
      fromSheetStatus: "1. Precomanda",
      toSheetStatus: "16. In asteptare",
      role: "operator",
      page: "Skin Look",
      merged: false,
    });
    expect(JSON.stringify(audit)).not.toContain(STATUS_TEST_PERSONAL.name);
    expect(JSON.stringify(audit)).not.toContain("69777888");
    expect(JSON.stringify(audit)).not.toContain(STATUS_TEST_PERSONAL.address);

    const queue = await queueOf(id);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      page: "Skin Look",
      from_legacy_status: "1. Precomanda",
      to_legacy_status: "16. In asteptare",
      actor_id: OPERATOR_SKIN.id,
      status: "pending",
      attempts: 0,
      last_error: null,
    });
    expect(queue[0]!.idempotency_key).toMatch(/^[0-9a-f]{64}$/);
  });

  const CASES: Array<[StatusAction, string, string]> = [
    // acțiune, statusul de pornire, valoarea de pornire din foaie
    ["on_hold", "pre_order", "1. Precomanda"],
    ["call_again", "on_hold", "16. In asteptare"],
    ["no_answer", "on_hold", "16. In asteptare"],
    ["cancel", "no_answer", "15. Nu a raspuns"],
    ["handover", "pre_order", "1. Precomanda"],
    ["returned_physically", "handed_to_courier_legacy", "3. Livrat"],
    ["exchange_returned", "handed_to_courier_legacy", "3. Livrat"],
  ];

  test.each(CASES)("acțiunea %s: `orders.status` și `legacy_status` iau valorile din plan, iar coada păstrează vechi → nou", async (action, status, legacy) => {
    const { id } = await seedStatusOrder(pool, { status, legacyStatus: legacy });

    const result = await change(OWNER, id, action);

    const definition = STATUS_ACTION_DEFINITIONS[action];
    expect(result).toMatchObject({ changed: true, status: definition.orderStatus, legacyStatus: definition.sheetValue });
    expect(await orderOf(id)).toEqual({ status: definition.orderStatus, legacy_status: definition.sheetValue });
    expect(await queueOf(id)).toEqual([
      expect.objectContaining({ from_legacy_status: legacy, to_legacy_status: definition.sheetValue, status: "pending" }),
    ]);
    // Evenimentul de status apare numai când statusul din Data Core s-a schimbat (`call_again` rămâne `on_hold`).
    const events = await statusEventsOf(id);
    expect(events.at(-1)).toEqual(
      status === definition.orderStatus ? { old_status: null, new_status: status } : { old_status: status, new_status: definition.orderStatus },
    );
  });

  test("toate cele șapte acțiuni sunt acoperite de tabelul de mai sus", () => {
    expect(CASES.map(([action]) => action).sort()).toEqual([...STATUS_ACTIONS].sort());
  });

  test("mesajul pentru Online numește foaia Online", async () => {
    const { id } = await seedStatusOrder(pool, { page: "Online" });
    const result = await change(OPERATOR_ONLINE, id, "no_answer");
    expect(result.message).toContain("foaia CRM Online");
    expect((await queueOf(id))[0]).toMatchObject({ page: "Online" });
  });

});

describe("idempotența", () => {
  test("retrimiterea aceleiași chei dă același rezultat: o schimbare, un rând în coadă, un jurnal, un eveniment", async () => {
    const { id } = await seedStatusOrder(pool);
    const key = randomUUID();

    const first = await change(OPERATOR_SKIN, id, "on_hold", key);
    const second = await change(OPERATOR_SKIN, id, "on_hold", key);

    expect(first.changed).toBe(true);
    expect(second).toMatchObject({ changed: false, orderId: id, action: "on_hold", status: "on_hold", legacyStatus: "16. In asteptare" });
    expect(second.message).toContain("deja salvată");
    expect(await queueOf(id)).toHaveLength(1);
    expect(await auditOf(id)).toHaveLength(1);
    expect(await statusEventsOf(id)).toHaveLength(2);
  });

  test("două cereri deodată cu aceeași cheie: una schimbă, cealaltă găsește schimbarea", async () => {
    const { id } = await seedStatusOrder(pool);
    const key = randomUUID();

    const results = await Promise.all([change(OPERATOR_SKIN, id, "no_answer", key), change(OPERATOR_SKIN, id, "no_answer", key)]);

    expect(results.map((result) => result.changed).sort()).toEqual([false, true]);
    expect(await queueOf(id)).toHaveLength(1);
    expect(await auditOf(id)).toHaveLength(1);
    expect(await orderOf(id)).toEqual({ status: "no_answer", legacy_status: "15. Nu a raspuns" });
  });

  test("retrimiterea rămâne un rezultat și după ce schimbarea a fost scrisă în foaie, sau a fost urmată de alta", async () => {
    const { id } = await seedStatusOrder(pool);
    const first = randomUUID();
    await change(OPERATOR_SKIN, id, "on_hold", first);
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'written'`);
    await change(OPERATOR_SKIN, id, "cancel", randomUUID());

    const replay = await change(OPERATOR_SKIN, id, "on_hold", first);

    expect(replay).toMatchObject({ changed: false, action: "on_hold", sync: { state: "written" } });
    expect(await orderOf(id)).toEqual({ status: "cancelled", legacy_status: "4. Anulat" });
    expect(await auditOf(id)).toHaveLength(2);
  });

  test("aceeași cheie la un alt cont nu e aceeași cerere: al doilea cont e judecat separat", async () => {
    const { id } = await seedStatusOrder(pool);
    const key = randomUUID();
    await change(OPERATOR_SKIN, id, "on_hold", key);
    // Ownerul cu aceeași cheie nu primește „rezultatul” altcuiva: cere aceeași acțiune și e refuzat ca „deja în acest status”.
    await expectError(change(OWNER, id, "on_hold", key), "refused", "same_status");
    expect(await auditOf(id)).toHaveLength(1);
  });
});

describe("refuzuri: nimic nu se scrie", () => {
  test("aceeași valoare ca cea curentă: „deja în acest status”", async () => {
    const { id } = await seedStatusOrder(pool, { status: "on_hold", legacyStatus: "16. In asteptare" });
    const before = await snapshotOfTables();
    const error = await expectError(change(OWNER, id, "on_hold"), "refused", "same_status");
    expect(error.message).toContain("deja");
    expect(await snapshotOfTables()).toEqual(before);
  });

  test("o tranziție care nu e în tabel: refuz clar, fără scriere", async () => {
    const cancelled = await seedStatusOrder(pool, { status: "cancelled", legacyStatus: "4. Anulat" });
    const refused = await seedStatusOrder(pool, { status: "refused_legacy", legacyStatus: "5. Refuz" });
    const exchanged = await seedStatusOrder(pool, { status: "exchange_returned_legacy", legacyStatus: "18. Schimb returnat" });
    const handed = await seedStatusOrder(pool, { status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    const open = await seedStatusOrder(pool);
    const before = await snapshotOfTables();

    for (const order of [cancelled, refused, exchanged]) {
      for (const action of STATUS_ACTIONS) {
        const error = await expectError(change(OWNER, order.id, action), "refused");
        expect(["same_status", "not_allowed"]).toContain(error.reason);
      }
    }
    await expectError(change(OWNER, handed.id, "cancel"), "refused", "not_allowed");
    await expectError(change(OWNER, handed.id, "on_hold"), "refused", "not_allowed");
    await expectError(change(OWNER, open.id, "returned_physically"), "refused", "not_allowed");
    await expectError(change(OWNER, open.id, "exchange_returned"), "refused", "not_allowed");
    expect(await snapshotOfTables()).toEqual(before);
  });

  test("o comandă cu pagină, dar fără status din foaie: refuz, nu există o valoare de verificat în foaie", async () => {
    const { id } = await seedStatusOrder(pool, { status: "approved", legacyStatus: null, crmId: null, source: "F", sourceOrderId: "meta:ai-1" });
    const before = await snapshotOfTables();
    const error = await expectError(change(OWNER, id, "cancel"), "refused", "no_sheet_status");
    expect(error.message).toContain("nu are încă un status în foaia CRM");
    expect(await snapshotOfTables()).toEqual(before);
  });

  test("un status gol în `legacy_status` se tratează ca lipsă, nu ca o valoare de verificat", async () => {
    const { id } = await seedStatusOrder(pool, { legacyStatus: "   " });
    const before = await snapshotOfTables();
    await expectError(change(OWNER, id, "cancel"), "refused", "no_sheet_status");
    expect(await snapshotOfTables()).toEqual(before);
  });

  test("pagina fără foaie configurată: 503 `sheet_not_configured`, nimic nu se schimbă", async () => {
    const { id } = await seedStatusOrder(pool, { page: "Online" });
    unconfigured.add("Online");
    const before = await snapshotOfTables();
    const error = await expectError(change(OWNER, id, "on_hold"), "sheet_not_configured");
    expect(error.message).toContain("CRM_ONLINE_SHEET_ID");
    expect(await snapshotOfTables()).toEqual(before);
    // Cealaltă pagină merge.
    const skin = await seedStatusOrder(pool);
    await expect(change(OWNER, skin.id, "on_hold")).resolves.toMatchObject({ changed: true });
  });

  test("cerere invalidă: acțiune necunoscută, cheie lipsă sau prea scurtă; ID inexistent sau care nu e UUID: not_found", async () => {
    const { id } = await seedStatusOrder(pool);
    const before = await snapshotOfTables();
    const bad = async (body: unknown, field: string) => {
      const error = await expectError(changeOrderStatus(deps(), OWNER, id, body), "invalid");
      expect(error.field, JSON.stringify(body)).toBe(field);
    };
    await bad({ action: "stergere", idempotencyKey: randomUUID() }, "action");
    await bad({ idempotencyKey: randomUUID() }, "action");
    await bad({ action: 7, idempotencyKey: randomUUID() }, "action");
    await bad({ action: "on_hold" }, "idempotencyKey");
    await bad({ action: "on_hold", idempotencyKey: "scurt" }, "idempotencyKey");
    await bad({ action: "on_hold", idempotencyKey: "are spatii in cheie, deci invalid" }, "idempotencyKey");
    await bad(null, "action");
    await bad("on_hold", "action");
    await bad([], "action");
    await expectError(change(OWNER, "99999999-9999-4999-8999-999999999999", "on_hold"), "not_found");
    await expectError(change(OWNER, "nu-e-uuid", "on_hold"), "not_found");
    expect(await snapshotOfTables()).toEqual(before);
  });
});

describe("drepturile (cu pagina comenzii)", () => {
  test("operatorul numai pe pagina lui, pentru apelurile și anularea; nu predarea și nu retururile", async () => {
    const skin = await seedStatusOrder(pool);
    const online = await seedStatusOrder(pool, { page: "Online" });
    await expectError(change(OPERATOR_SKIN, online.id, "on_hold"), "forbidden");
    await expectError(change(OPERATOR_ONLINE, skin.id, "cancel"), "forbidden");
    await expectError(change(OPERATOR_SKIN, skin.id, "handover"), "forbidden");
    await expect(change(OPERATOR_SKIN, skin.id, "cancel")).resolves.toMatchObject({ changed: true });
    await expect(change(OPERATOR_ONLINE, online.id, "call_again")).resolves.toMatchObject({ changed: true });
  });

  test("apelurile (Operator): rezultatul apelului și anularea pe ambele pagini; nu predarea la curier", async () => {
    const skin = await seedStatusOrder(pool);
    const online = await seedStatusOrder(pool, { page: "Online" });
    await expect(change(CALLER, skin.id, "no_answer")).resolves.toMatchObject({ changed: true });
    await expect(change(CALLER, online.id, "cancel")).resolves.toMatchObject({ changed: true });
    const other = await seedStatusOrder(pool);
    await expectError(change(CALLER, other.id, "handover"), "forbidden");
  });

  test("logistica (Victor): predarea, returul fizic și schimbul pe ambele pagini; nu anularea și nu apelurile", async () => {
    const skin = await seedStatusOrder(pool);
    const handed = await seedStatusOrder(pool, { page: "Online", status: "handed_to_courier_legacy", legacyStatus: "3. Livrat" });
    await expectError(change(LOGISTICS, skin.id, "cancel"), "forbidden");
    await expectError(change(LOGISTICS, skin.id, "on_hold"), "forbidden");
    await expect(change(LOGISTICS, skin.id, "handover")).resolves.toMatchObject({ changed: true, status: "handed_to_courier_legacy" });
    await expect(change(LOGISTICS, handed.id, "returned_physically")).resolves.toMatchObject({ changed: true, status: "refused_legacy" });
  });

  test("conținutul și contabilitatea nu pot nicio acțiune", async () => {
    const { id } = await seedStatusOrder(pool);
    for (const account of [CONTENT, ACCOUNTING]) {
      for (const action of STATUS_ACTIONS) await expectError(change(account, id, action), "forbidden");
    }
    expect(await queueOf(id)).toEqual([]);
  });

  test("dreptul se verifică înaintea tranziției: un refuz de drept nu dezvăluie starea comenzii", async () => {
    const { id } = await seedStatusOrder(pool, { page: "Online", status: "cancelled", legacyStatus: "4. Anulat" });
    // Operatorul Skin ar primi „nu e permis” dacă dreptul s-ar verifica al doilea.
    await expectError(change(OPERATOR_SKIN, id, "cancel"), "forbidden");
  });

  test("un cont inactiv nu poate nimic, nici ownerul", async () => {
    const { id } = await seedStatusOrder(pool);
    await expectError(change({ ...OWNER, active: false }, id, "on_hold"), "forbidden");
  });

  test("comanda fără pagină: numai ownerul, fără foaie (nu se pune nimic în coadă)", async () => {
    const { id } = await seedStatusOrder(pool, { page: null, crmId: null, source: "F", sourceOrderId: "meta:fara-pagina", legacyStatus: null });
    for (const account of [OPERATOR_SKIN, OPERATOR_ONLINE, CALLER, LOGISTICS, CONTENT, ACCOUNTING]) {
      for (const action of ["on_hold", "cancel", "handover"] as const) await expectError(change(account, id, action), "forbidden");
    }
    const result = await change(ENV_OWNER_USER, id, "cancel");
    expect(result).toMatchObject({ changed: true, status: "cancelled", legacyStatus: "4. Anulat", sync: null });
    expect(result.message).toContain("nu are pagină CRM");
    expect(await orderOf(id)).toEqual({ status: "cancelled", legacy_status: "4. Anulat" });
    expect(await queueOf(id)).toEqual([]);
    expect(await auditOf(id)).toHaveLength(1);
    // Fără pagină nu există foaie: nici refuzul „foaie neconfigurată” nu se aplică.
    unconfigured.add("Skin Look");
    unconfigured.add("Online");
    const another = await seedStatusOrder(pool, { page: null, crmId: null, source: "F", sourceOrderId: "meta:fara-pagina-2", legacyStatus: null });
    await expect(change(OWNER, another.id, "no_answer")).resolves.toMatchObject({ changed: true, sync: null });
  });
});

describe("o singură schimbare activă pe comandă", () => {
  test("a doua schimbare înainte de scriere actualizează intenția rândului din coadă; `from` rămâne valoarea din foaie", async () => {
    const { id } = await seedStatusOrder(pool);
    await change(OPERATOR_SKIN, id, "on_hold");
    const [original] = await queueOf(id);

    const second = await change(OPERATOR_SKIN, id, "cancel");

    expect(second).toMatchObject({ changed: true, status: "cancelled", legacyStatus: "4. Anulat", sync: { state: "pending" } });
    const queue = await queueOf(id);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      id: original!.id,
      from_legacy_status: "1. Precomanda",
      to_legacy_status: "4. Anulat",
      status: "pending",
      attempts: 0,
      idempotency_key: original!.idempotency_key,
    });
    expect(await orderOf(id)).toEqual({ status: "cancelled", legacy_status: "4. Anulat" });
    const audit = await auditOf(id);
    expect(audit).toHaveLength(2);
    expect(audit[1]!.details).toMatchObject({ action: "cancel", fromSheetStatus: "16. In asteptare", toSheetStatus: "4. Anulat", merged: true });
    expect((await statusEventsOf(id)).map((event) => event.new_status)).toEqual(["pre_order", "on_hold", "cancelled"]);
  });

  test("retrimiterea celei de-a doua cereri (cu intenția actualizată) nu o aplică din nou", async () => {
    const { id } = await seedStatusOrder(pool);
    const firstKey = randomUUID();
    const secondKey = randomUUID();
    await change(OPERATOR_SKIN, id, "on_hold", firstKey);
    await change(OPERATOR_SKIN, id, "no_answer", secondKey);

    const secondReplay = await change(OPERATOR_SKIN, id, "no_answer", secondKey);
    const firstReplay = await change(OPERATOR_SKIN, id, "on_hold", firstKey);

    expect(secondReplay).toMatchObject({ changed: false, action: "no_answer", sync: { state: "pending" } });
    // Cererea veche nu readuce statusul vechi: se recunoaște ca deja aplicată.
    expect(firstReplay).toMatchObject({ changed: false, action: "on_hold" });
    expect(await orderOf(id)).toEqual({ status: "no_answer", legacy_status: "15. Nu a raspuns" });
    expect((await queueOf(id))[0]).toMatchObject({ to_legacy_status: "15. Nu a raspuns" });
    expect(await auditOf(id)).toHaveLength(2);
  });

  test("cât timp rândul se scrie (`writing`), o nouă schimbare e refuzată: „așteaptă sincronizarea”", async () => {
    const { id } = await seedStatusOrder(pool);
    await change(OPERATOR_SKIN, id, "on_hold");
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'writing'`);
    const before = await snapshotOfTables();

    const error = await expectError(change(OPERATOR_SKIN, id, "cancel"), "refused", "sync_pending");

    expect(error.message).toContain("sincronizarea");
    expect(await snapshotOfTables()).toEqual(before);
    expect(await orderOf(id)).toEqual({ status: "on_hold", legacy_status: "16. In asteptare" });
    expect((await queueOf(id))[0]).toMatchObject({ status: "writing", to_legacy_status: "16. In asteptare" });
  });

  test("dacă valoarea din coadă nu mai coincide cu statusul din CRM, schimbarea e refuzată, nu combinată", async () => {
    const { id } = await seedStatusOrder(pool);
    await change(OPERATOR_SKIN, id, "on_hold");
    // Starea nu mai e coerentă (cineva a atins coloana direct): intenția rândului nu se ghicește.
    await pool.query(`UPDATE orders SET legacy_status = '14. Apel repetat' WHERE id = $1`, [id]);
    await expectError(change(OPERATOR_SKIN, id, "cancel"), "refused", "sync_pending");
    expect((await queueOf(id))[0]).toMatchObject({ to_legacy_status: "16. In asteptare" });
  });

  test("un conflict nerezolvat blochează schimbările noi pe comandă", async () => {
    const { id } = await seedStatusOrder(pool);
    await change(OPERATOR_SKIN, id, "on_hold");
    await pool.query(`UPDATE crm_status_sheet_writes SET status = 'conflict', last_error = 'sheet_status_conflict:4. Anulat'`);
    const before = await snapshotOfTables();

    const error = await expectError(change(OPERATOR_SKIN, id, "cancel"), "refused", "sync_conflict");

    expect(error.message).toContain("conflict");
    expect(await snapshotOfTables()).toEqual(before);
  });

  test("după `written` sau `needs_operator` comanda primește o schimbare nouă, cu `from` = statusul curent din CRM", async () => {
    for (const closed of ["written", "needs_operator"]) {
      const { id } = await seedStatusOrder(pool);
      await change(OPERATOR_SKIN, id, "on_hold");
      await pool.query(`UPDATE crm_status_sheet_writes SET status = $2 WHERE order_id = $1`, [id, closed]);

      await expect(change(OPERATOR_SKIN, id, "no_answer"), closed).resolves.toMatchObject({ changed: true, sync: { state: "pending" } });

      const queue = await queueOf(id);
      expect(queue.map((row) => row.status), closed).toEqual([closed, "pending"]);
      expect(queue[1], closed).toMatchObject({ from_legacy_status: "16. In asteptare", to_legacy_status: "15. Nu a raspuns" });
    }
  });

  test("două cereri deodată cu acțiuni diferite: rămâne un singur rând activ, coerent cu statusul din CRM", async () => {
    const { id } = await seedStatusOrder(pool);

    await Promise.all([change(OWNER, id, "on_hold"), change(OWNER, id, "no_answer")]);

    const queue = await queueOf(id);
    expect(queue).toHaveLength(1);
    const order = await orderOf(id);
    expect(queue[0]).toMatchObject({ from_legacy_status: "1. Precomanda", to_legacy_status: order.legacy_status, status: "pending" });
    expect(["16. In asteptare", "15. Nu a raspuns"]).toContain(order.legacy_status);
    expect(await auditOf(id)).toHaveLength(2);
  });

  test("comenzi diferite nu se încurcă între ele", async () => {
    const a = await seedStatusOrder(pool);
    const b = await seedStatusOrder(pool);
    await Promise.all([change(OWNER, a.id, "on_hold"), change(OWNER, b.id, "cancel")]);
    expect((await queueOf(a.id))[0]).toMatchObject({ to_legacy_status: "16. In asteptare" });
    expect((await queueOf(b.id))[0]).toMatchObject({ to_legacy_status: "4. Anulat" });
  });
});

describe("rolul ownerului din env", () => {
  test("`env-owner` poate schimba statusul; în coadă rămâne `env-owner` ca actor, în jurnal numele de utilizator", async () => {
    const { id } = await seedStatusOrder(pool);
    await change(ENV_OWNER_USER, id, "cancel");
    expect((await queueOf(id))[0]).toMatchObject({ actor_id: "env-owner" });
    expect((await auditOf(id))[0]).toMatchObject({ actor_id: "Owner-env" });
  });

  test("un cont inventat cu rol necunoscut nu primește nimic (fail-closed)", async () => {
    const { id } = await seedStatusOrder(pool);
    await expectError(change(user({ role: "admin" as never, page: null }), id, "cancel"), "forbidden");
  });
});
