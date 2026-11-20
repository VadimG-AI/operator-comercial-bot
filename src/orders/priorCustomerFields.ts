import type { Pool } from "pg";

import type { ConversationMessage } from "../ai/conversationState.js";

export type PriorCustomerFields = {
  customerName: string;
  phone: string;
  deliveryAddress: string;
};

export function hasRepeatPurchaseIntent(
  messages: readonly ConversationMessage[],
): boolean {
  return messages.some((message) => {
    if (message.role !== "customer") return false;
    const text = message.text
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/gu, "")
      .toLocaleLowerCase("ro-MD");
    return /\b(?:am\s+mai\s+(?:luat|cumparat|comandat)|(?:vreau|doresc)\s+sa\s+mai\s+(?:comand|cumpar)|mai\s+comand|comand\s+din\s+nou)\b/u.test(text);
  });
}

/**
 * Refolosește datele CRM numai pentru un nume de profil identic și numai dacă
 * toate comenzile istorice cu date au exact același telefon și aceeași adresă.
 * Orice conflict sau câmp lipsă înseamnă că operatorul trebuie să le ceară din nou.
 */
export async function loadUniquePriorCustomerFields(
  pool: Pick<Pool, "query">,
  profileName: string,
  currentConversationId: string,
): Promise<PriorCustomerFields | undefined> {
  const result = await pool.query<{
    phone: string | null;
    delivery_address: string | null;
    phone_variants: string;
    address_variants: string;
  }>(
    `SELECT min(customer_phone) FILTER (WHERE btrim(customer_phone) <> '') AS phone,
            min(delivery_address) FILTER (WHERE btrim(delivery_address) <> '') AS delivery_address,
            count(DISTINCT regexp_replace(customer_phone, '[^0-9]+', '', 'g'))
              FILTER (WHERE btrim(customer_phone) <> '')::text AS phone_variants,
            count(DISTINCT lower(regexp_replace(btrim(delivery_address), '\\s+', ' ', 'g')))
              FILTER (WHERE btrim(delivery_address) <> '')::text AS address_variants
       FROM orders
      WHERE lower(regexp_replace(btrim(customer_name), '\\s+', ' ', 'g')) =
            lower(regexp_replace(btrim($1), '\\s+', ' ', 'g'))
        AND (conversation_id IS NULL OR conversation_id <> $2)`,
    [profileName, currentConversationId],
  );
  const row = result.rows[0];
  if (
    row?.phone === null || row?.phone === undefined ||
    row.delivery_address === null ||
    row.phone_variants !== "1" || row.address_variants !== "1"
  ) {
    return undefined;
  }
  return {
    customerName: profileName.trim(),
    phone: row.phone,
    deliveryAddress: row.delivery_address,
  };
}
