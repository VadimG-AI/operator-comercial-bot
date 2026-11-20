import type { Pool } from "pg";

import type { InboundEvent } from "../domain/types.js";

export type EventRepository = {
  ingestEvent(input: InboundEvent): Promise<"accepted" | "duplicate">;
};

export function createEventRepository(pool: Pool): EventRepository {
  return {
    async ingestEvent(input) {
      const client = await pool.connect();

      try {
        await client.query("BEGIN");
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO inbound_events
             (provider, provider_event_id, event_type, occurred_at, raw_payload)
           VALUES ($1, $2, $3, $4, $5::jsonb)
           ON CONFLICT (provider, provider_event_id) DO NOTHING
           RETURNING id`,
          [
            input.provider,
            input.providerEventId,
            input.eventType,
            input.occurredAt,
            JSON.stringify(input.payload),
          ],
        );

        const eventId = inserted.rows[0]?.id;
        if (eventId === undefined) {
          await client.query("COMMIT");
          return "duplicate";
        }

        await client.query(
          `INSERT INTO jobs
             (job_type, state, payload, effect_key, next_attempt_at)
           VALUES ('PROCESS_EVENT', 'queued', $1::jsonb, $2, now())`,
          [JSON.stringify({ inboundEventId: eventId }), `process-event:${eventId}`],
        );
        await client.query("COMMIT");
        return "accepted";
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
