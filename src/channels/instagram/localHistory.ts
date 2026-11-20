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

export function createInstagramLocalConversationReader(
  pool: Pool,
): SendPulseConversationReader {
  return {
    async getConversationHistory(contactId) {
      if (contactId.trim().length === 0) return undefined;

      const link = await pool.query<{ conversation_id: string }>(
        `SELECT conversation_id FROM provider_links
         WHERE provider = 'meta' AND channel = 'instagram'
           AND external_id = $1 AND conversation_id IS NOT NULL`,
        [contactId],
      );
      if (link.rows.length !== 1) return undefined;

      const rows = await pool.query<MessageRow>(
        `SELECT id, provider_message_id, body, occurred_at, direction,
                COALESCE((raw_payload->>'hasAttachments')::boolean, false) AS has_attachments
         FROM messages
         WHERE conversation_id = $1 AND provider = 'meta' AND channel = 'instagram'
         ORDER BY occurred_at DESC, created_at DESC, id DESC`,
        [link.rows[0]!.conversation_id],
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
