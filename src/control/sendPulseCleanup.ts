import type { Pool } from "pg";

import type { CleanupReport, CleanupStore } from "../workers/cleanupWorker.js";

export type CleanupCandidate = {
  contactId: string;
  providerContactId: string;
  lastActivityAt: Date;
  hasActiveConversation: boolean;
  hasOpenOrder: boolean;
  hasComplaint: boolean;
  hasOpenException: boolean;
  hasPendingJob: boolean;
  hasLocalPersistenceProof: boolean;
};

export type CleanupDecision = { eligible: boolean; reasons: string[] };

export function usageAction(usage: { used: number; limit: number }): "none" | "alert" | "cleanup" {
  if (usage.limit <= 0) return "alert";
  const ratio = usage.used / usage.limit;
  if (ratio >= 0.9) return "cleanup";
  if (ratio >= 0.8) return "alert";
  return "none";
}

export function evaluateCleanupCandidate(
  candidate: CleanupCandidate,
  now: Date,
): CleanupDecision {
  const reasons: string[] = [];
  const inactiveMs = now.getTime() - candidate.lastActivityAt.getTime();
  if (inactiveMs <= 35 * 24 * 60 * 60 * 1_000) reasons.push("inactive_35_days_not_met");
  if (!candidate.hasLocalPersistenceProof) reasons.push("missing_local_persistence");
  if (candidate.hasActiveConversation) reasons.push("active_conversation");
  if (candidate.hasOpenOrder) reasons.push("open_order");
  if (candidate.hasComplaint) reasons.push("complaint");
  if (candidate.hasOpenException) reasons.push("open_exception");
  if (candidate.hasPendingJob) reasons.push("pending_job");
  return { eligible: reasons.length === 0, reasons };
}

export function createPostgresCleanupStore(pool: Pool): CleanupStore {
  async function readSwitch(name: string): Promise<boolean> {
    const result = await pool.query<{ enabled: boolean }>(
      "SELECT enabled FROM runtime_switches WHERE key = $1",
      [name],
    );
    return result.rows[0]?.enabled ?? false;
  }

  return {
    async selectCandidates() {
      const result = await pool.query<{
        contact_id: string;
        external_id: string;
        last_activity_at: Date;
        has_active_conversation: boolean;
        has_open_order: boolean;
        has_complaint: boolean;
        has_open_exception: boolean;
        has_pending_job: boolean;
        has_local_persistence_proof: boolean;
      }>(
        `SELECT contact.id AS contact_id,
                link.external_id,
                COALESCE(MAX(message.occurred_at), contact.updated_at) AS last_activity_at,
                EXISTS (SELECT 1 FROM conversations c WHERE c.contact_id = contact.id AND c.state <> 'CLOSED') AS has_active_conversation,
                EXISTS (SELECT 1 FROM orders o JOIN conversations c ON c.id = o.conversation_id WHERE c.contact_id = contact.id AND o.status NOT IN ('completed', 'cancelled')) AS has_open_order,
                EXISTS (SELECT 1 FROM exceptions e JOIN conversations c ON c.id = e.conversation_id WHERE c.contact_id = contact.id AND e.status = 'open' AND e.code ILIKE '%complaint%') AS has_complaint,
                EXISTS (SELECT 1 FROM exceptions e JOIN conversations c ON c.id = e.conversation_id WHERE c.contact_id = contact.id AND e.status = 'open') AS has_open_exception,
                EXISTS (SELECT 1 FROM jobs j WHERE j.state IN ('queued', 'running') AND j.payload->>'contactId' = contact.id::text) AS has_pending_job,
                TRUE AS has_local_persistence_proof
         FROM contacts AS contact
         JOIN provider_links AS link
           ON link.contact_id = contact.id AND link.provider = 'sendpulse'
         LEFT JOIN conversations AS conversation ON conversation.contact_id = contact.id
         LEFT JOIN messages AS message ON message.conversation_id = conversation.id
         GROUP BY contact.id, link.external_id`,
      );
      return result.rows.map((row) => ({
        contactId: row.contact_id,
        providerContactId: row.external_id,
        lastActivityAt: row.last_activity_at,
        hasActiveConversation: row.has_active_conversation,
        hasOpenOrder: row.has_open_order,
        hasComplaint: row.has_complaint,
        hasOpenException: row.has_open_exception,
        hasPendingJob: row.has_pending_job,
        hasLocalPersistenceProof: row.has_local_persistence_proof,
      }));
    },
    cleanupEnabled: () => readSwitch("SENDPULSE_CLEANUP"),
    productionDeletionApproved: () => readSwitch("SENDPULSE_DELETION_APPROVED"),
    async latestDryRun() {
      const result = await pool.query<{
        id: string;
        mode: "dry-run";
        created_at: Date;
        usage: { used: number; limit: number };
        eligible_provider_ids: string[];
        deleted_provider_ids: string[];
      }>(
        `SELECT id, mode, created_at, usage, eligible_provider_ids, deleted_provider_ids
         FROM sendpulse_cleanup_reports WHERE mode = 'dry-run'
         ORDER BY created_at DESC LIMIT 1`,
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            id: row.id,
            mode: row.mode,
            createdAt: row.created_at,
            usage: row.usage,
            eligibleProviderIds: row.eligible_provider_ids,
            deletedProviderIds: row.deleted_provider_ids,
          };
    },
    async saveReport(report) {
      const result = await pool.query<{ id: string; created_at: Date }>(
        `INSERT INTO sendpulse_cleanup_reports
           (mode, usage, eligible_provider_ids, deleted_provider_ids, candidate_decisions)
         VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5::jsonb)
         RETURNING id, created_at`,
        [
          report.mode,
          JSON.stringify(report.usage),
          JSON.stringify(report.eligibleProviderIds),
          JSON.stringify(report.deletedProviderIds),
          JSON.stringify(report.decisions ?? []),
        ],
      );
      return { ...report, id: result.rows[0]!.id, createdAt: result.rows[0]!.created_at } as CleanupReport;
    },
  };
}
