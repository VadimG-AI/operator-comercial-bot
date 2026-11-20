import { randomInt, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { createContactRepository, normalizeMdPhone } from "../../src/db/contactRepository.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createPool } from "../../src/db/pool.js";

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgresql://ai_seller:dev_only_password@127.0.0.1:55432/ai_seller";

const pool = createPool(databaseUrl);
const repository = createContactRepository(pool);

function randomNationalNumber(): string {
  return `60${randomInt(0, 1_000_000).toString().padStart(6, "0")}`;
}

function localPhone(nationalNumber: string): string {
  return `0${nationalNumber.slice(0, 2)} ${nationalNumber.slice(2, 5)} ${nationalNumber.slice(5)}`;
}

function internationalPhone(nationalNumber: string): string {
  return `+373 ${nationalNumber.slice(0, 2)} ${nationalNumber.slice(2, 5)} ${nationalNumber.slice(5)}`;
}

describe("Moldovan contact phone normalization", () => {
  test.each([
    ["060 123 456", "37360123456"],
    ["+373 60 123 456", "37360123456"],
    ["+373 (60) 123-456", "37360123456"],
    ["060.123.456", "37360123456"],
    ["+373/60/123/456", "37360123456"],
    ["00373 60 123 456", "37360123456"],
  ])("normalizes %s to %s", (phone, expected) => {
    expect(normalizeMdPhone(phone)).toBe(expected);
  });

  test.each(["6012345", "0601234567", "373601234560", "abc60123456"])(
    "rejects invalid phone %s deterministically",
    (phone) => {
      expect(() => normalizeMdPhone(phone)).toThrowError("invalid_contact_phone");
    },
  );
});

describe("contact repository", () => {
  beforeAll(async () => {
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  test("normalizes and persists a valid Moldovan phone", async () => {
    const nationalNumber = randomNationalNumber();
    const rawPhone = localPhone(nationalNumber);
    const created = await repository.createContact({ phone: rawPhone });
    const saved = await pool.query<{
      phone: string | null;
      phone_normalized: string | null;
    }>("SELECT phone, phone_normalized FROM contacts WHERE id = $1", [created.id]);

    expect(saved.rows).toEqual([
      { phone: rawPhone, phone_normalized: `373${nationalNumber}` },
    ]);
    expect(created.possibleDuplicateContactIds).toEqual([]);
  });

  test("matches equivalent local and international phone formats", async () => {
    const nationalNumber = randomNationalNumber();
    const first = await repository.createContact({ phone: localPhone(nationalNumber) });
    const second = await repository.createContact({
      phone: `00373 ${nationalNumber.slice(0, 2)} ${nationalNumber.slice(2, 5)} ${nationalNumber.slice(5)}`,
    });

    expect(second.possibleDuplicateContactIds).toEqual([first.id]);

    const saved = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM contacts
       WHERE phone_normalized = $1`,
      [`373${nationalNumber}`],
    );
    expect(saved.rows[0]?.count).toBe("2");
  });

  test("rejects invalid repository input without inserting a row", async () => {
    const invalidPhone = `invalid-${randomUUID()}`;
    const before = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM contacts WHERE phone = $1",
      [invalidPhone],
    );

    await expect(repository.createContact({ phone: invalidPhone })).rejects.toThrowError(
      "invalid_contact_phone",
    );

    const after = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM contacts WHERE phone = $1",
      [invalidPhone],
    );
    expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
  });

  test("allows a contact without a phone", async () => {
    const created = await repository.createContact({ displayName: "Contact without phone" });
    const saved = await pool.query<{
      display_name: string | null;
      phone: string | null;
      phone_normalized: string | null;
    }>("SELECT display_name, phone, phone_normalized FROM contacts WHERE id = $1", [created.id]);

    expect(saved.rows).toEqual([
      {
        display_name: "Contact without phone",
        phone: null,
        phone_normalized: null,
      },
    ]);
  });

  test("keeps both contacts and writes a PII-free duplicate audit", async () => {
    const nationalNumber = randomNationalNumber();
    const rawPhone = localPhone(nationalNumber);
    const first = await repository.createContact({
      displayName: "First contact",
      phone: rawPhone,
      email: "first@example.test",
    });
    const second = await repository.createContact({
      displayName: "Second contact",
      phone: internationalPhone(nationalNumber),
      email: "second@example.test",
    });

    expect(second.possibleDuplicateContactIds).toEqual([first.id]);

    const contacts = await pool.query<{
      id: string;
      display_name: string | null;
      phone_normalized: string | null;
      email: string | null;
    }>(
      `SELECT id, display_name, phone_normalized, email
       FROM contacts
       WHERE id = ANY($1::uuid[])
       ORDER BY id`,
      [[first.id, second.id]],
    );
    expect(contacts.rows).toHaveLength(2);
    expect(contacts.rows.map((row) => row.display_name).sort()).toEqual([
      "First contact",
      "Second contact",
    ]);
    expect(contacts.rows.map((row) => row.email).sort()).toEqual([
      "first@example.test",
      "second@example.test",
    ]);
    expect(contacts.rows.every((row) => row.phone_normalized === `373${nationalNumber}`)).toBe(
      true,
    );

    const audit = await pool.query<{ action: string; entity_type: string; details: unknown }>(
      `SELECT action, entity_type, details
       FROM audit_log
       WHERE entity_id = $1 AND action = 'possible_duplicate_contact'`,
      [second.id],
    );
    expect(audit.rows).toEqual([
      {
        action: "possible_duplicate_contact",
        entity_type: "contact",
        details: {
          candidateContactIds: [first.id],
          match: "phone_normalized",
        },
      },
    ]);
    const auditText = JSON.stringify(audit.rows[0]?.details);
    expect(auditText).not.toContain(rawPhone);
    expect(auditText).not.toContain(`373${nationalNumber}`);
  });

  test("rolls back the new contact when duplicate audit insertion fails", async () => {
    const nationalNumber = randomNationalNumber();
    const normalizedPhone = `373${nationalNumber}`;
    const first = await repository.createContact({ phone: localPhone(nationalNumber) });
    const suffix = randomUUID().replaceAll("-", "");
    const functionName = `reject_contact_duplicate_audit_${suffix}`;
    const triggerName = `reject_contact_duplicate_audit_${suffix}`;
    let functionCreated = false;
    let triggerCreated = false;

    try {
      await pool.query(
        `CREATE FUNCTION ${functionName}()
         RETURNS trigger
         LANGUAGE plpgsql
         AS $$
         BEGIN
           IF NEW.action = 'possible_duplicate_contact' THEN
             RAISE EXCEPTION 'forced_contact_audit_failure';
           END IF;
           RETURN NEW;
         END;
         $$`,
      );
      functionCreated = true;
      await pool.query(
        `CREATE TRIGGER ${triggerName}
         BEFORE INSERT ON audit_log
         FOR EACH ROW EXECUTE FUNCTION ${functionName}()`,
      );
      triggerCreated = true;

      await expect(
        repository.createContact({ phone: `00373${nationalNumber}` }),
      ).rejects.toThrowError("forced_contact_audit_failure");

      const saved = await pool.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM contacts WHERE phone_normalized = $1",
        [normalizedPhone],
      );
      expect(saved.rows[0]?.count).toBe("1");
      expect(first.id).toBeTruthy();
    } finally {
      if (triggerCreated) {
        await pool.query(`DROP TRIGGER ${triggerName} ON audit_log`);
      }
      if (functionCreated) {
        await pool.query(`DROP FUNCTION ${functionName}()`);
      }
    }
  });

  test("accepts direct valid phone inserts and rejects direct invalid inserts", async () => {
    const nationalNumber = randomNationalNumber();
    const directInsert = await pool.query<{ id: string }>(
      "INSERT INTO contacts (phone) VALUES ($1) RETURNING id",
      [`0${nationalNumber}`],
    );
    const saved = await pool.query<{ phone_normalized: string | null }>(
      "SELECT phone_normalized FROM contacts WHERE id = $1",
      [directInsert.rows[0]?.id],
    );
    expect(saved.rows[0]?.phone_normalized).toBe(`373${nationalNumber}`);

    await expect(
      pool.query("INSERT INTO contacts (phone) VALUES ($1)", ["not-a-phone"]),
    ).rejects.toMatchObject({ code: "22023" });
  });
});
