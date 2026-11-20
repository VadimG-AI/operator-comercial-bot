import type { Pool } from "pg";

export type CreateContactInput = {
  displayName?: string;
  phone?: string;
  email?: string;
};

export type CreateContactResult = {
  id: string;
  possibleDuplicateContactIds: string[];
};

export type ContactRepository = {
  createContact(input: CreateContactInput): Promise<CreateContactResult>;
};

export function normalizeMdPhone(phone: string): string {
  if (!/^[+0-9 ().\/-]+$/.test(phone)) {
    throw new Error("invalid_contact_phone");
  }

  const compactPhone = phone.replace(/[ ().\/-]/g, "");
  const match = compactPhone.match(/^(?:\+373|00373|373|0)?([0-9]{8})$/);
  const nationalNumber = match?.[1];
  if (nationalNumber === undefined) {
    throw new Error("invalid_contact_phone");
  }

  return `373${nationalNumber}`;
}

export function createContactRepository(pool: Pool): ContactRepository {
  return {
    async createContact(input) {
      const hasPhone = input.phone !== undefined && input.phone.replaceAll(" ", "") !== "";
      const phone = hasPhone ? input.phone! : null;
      const normalizedPhone = hasPhone ? normalizeMdPhone(input.phone!) : null;
      const client = await pool.connect();

      try {
        await client.query("BEGIN");

        let possibleDuplicateContactIds: string[] = [];
        if (normalizedPhone !== null) {
          await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
            `contact-phone:${normalizedPhone}`,
          ]);
          const candidates = await client.query<{ id: string }>(
            `SELECT id
             FROM contacts
             WHERE phone_normalized = $1
             ORDER BY id`,
            [normalizedPhone],
          );
          possibleDuplicateContactIds = candidates.rows.map((row) => row.id);
        }

        const inserted = await client.query<{ id: string }>(
          `INSERT INTO contacts (display_name, phone, email)
           VALUES ($1, $2, $3)
           RETURNING id`,
          [input.displayName ?? null, phone, input.email ?? null],
        );
        const id = inserted.rows[0]?.id;
        if (id === undefined) {
          throw new Error("contact_insert_returned_no_id");
        }

        if (possibleDuplicateContactIds.length > 0) {
          await client.query(
            `INSERT INTO audit_log
               (actor_type, action, entity_type, entity_id, details)
             VALUES ('system', 'possible_duplicate_contact', 'contact', $1, $2::jsonb)`,
            [
              id,
              JSON.stringify({
                candidateContactIds: possibleDuplicateContactIds,
                match: "phone_normalized",
              }),
            ],
          );
        }

        await client.query("COMMIT");
        return { id, possibleDuplicateContactIds };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
