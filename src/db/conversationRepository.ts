import type { Pool } from "pg";

import type {
  ConversationState,
  MessageInput,
  MessageRecord,
} from "../domain/types.js";

export type ConversationRepository = {
  appendMessage(input: MessageInput): Promise<MessageRecord>;
  setConversationState(id: string, state: ConversationState): Promise<void>;
};

type MessageRow = {
  id: string;
  conversation_id: string;
  direction: "inbound" | "outbound";
  provider: string;
  channel: string;
  provider_message_id: string | null;
  body: string | null;
  occurred_at: Date;
  raw_payload: unknown;
  created_at: Date;
};

export function createConversationRepository(pool: Pool): ConversationRepository {
  return {
    async appendMessage(input) {
      const result = await pool.query<MessageRow>(
        `INSERT INTO messages
           (conversation_id, direction, provider, channel, provider_message_id,
            body, occurred_at, raw_payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING *`,
        [
          input.conversationId,
          input.direction,
          input.provider,
          input.channel,
          input.providerMessageId ?? null,
          input.body ?? null,
          input.occurredAt,
          JSON.stringify(input.payload ?? {}),
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new Error("Message insert returned no row");
      }

      return {
        id: row.id,
        conversationId: row.conversation_id,
        direction: row.direction,
        provider: row.provider,
        channel: row.channel,
        occurredAt: row.occurred_at,
        createdAt: row.created_at,
        ...(row.provider_message_id === null
          ? {}
          : { providerMessageId: row.provider_message_id }),
        ...(row.body === null ? {} : { body: row.body }),
        payload: row.raw_payload,
      };
    },

    async setConversationState(id, state) {
      const result = await pool.query(
        `UPDATE conversations
         SET state = $2, updated_at = now()
         WHERE id = $1`,
        [id, state],
      );
      if (result.rowCount !== 1) {
        throw new Error(`Conversation not found: ${id}`);
      }
    },
  };
}
