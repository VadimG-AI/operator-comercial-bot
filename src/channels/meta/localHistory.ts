import type { Pool } from "pg";

import type {
  SendPulseConversationReader,
  SendPulseHistoryMessage,
} from "../sendpulse/historyClient.js";

type MessageRow = {
  id: string;
  provider_message_id: string | null;
  body: string | null;
  occurred_at: Date;
  direction: "inbound" | "outbound";
  has_attachments: boolean;
};

// Meta nu are un API de istoric ca SendPulse: mesajele și ecourile intră toate prin
// webhook, deci baza proprie este istoria completă pentru verificarea de dinainte de trimitere.
export function createMetaConversationReader(pool: Pool): SendPulseConversationReader {
  return {
    async getConversationHistory(contactId) {
      const link = await pool.query<{ conversation_id: string }>(
        `SELECT conversation_id FROM provider_links
         WHERE provider = 'meta' AND channel = 'messenger'
           AND external_id = $1 AND conversation_id IS NOT NULL`,
        [contactId],
      );
      const conversationId = link.rows[0]?.conversation_id;
      if (conversationId === undefined) {
        return undefined;
      }

      const rows = await pool.query<MessageRow>(
        `SELECT id, provider_message_id, body, occurred_at, direction,
                COALESCE((raw_payload->>'hasAttachments')::boolean, false) AS has_attachments
         FROM messages
         WHERE conversation_id = $1 AND provider = 'meta' AND channel = 'messenger'
         ORDER BY occurred_at DESC, created_at DESC, id DESC`,
        [conversationId],
      );
      const messages: SendPulseHistoryMessage[] = rows.rows.map((row) => ({
        id: row.id,
        ...(row.provider_message_id === null
          ? {}
          : { providerMessageId: row.provider_message_id }),
        ...(row.body === null ? {} : { text: row.body }),
        occurredAt: row.occurred_at,
        direction: row.direction,
        hasAttachments: row.has_attachments,
      }));
      return { messages, complete: true };
    },
  };
}
