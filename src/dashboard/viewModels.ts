import type { Pool } from "pg";

import {
  readRuntimeKnowledgeVersion,
  suppressStaleReplyAndScheduleReplacement,
} from "../control/knowledgeVersionGuard.js";
import type {
  OperatorHandoffReasonCode,
  RecommendedActionCode,
} from "../db/conversationWorkflowRepository.js";
import { redactPii } from "../workers/redactPii.js";

export type SystemStatusView = {
  providerStatus: string;
  queuedJobs: number;
  openOrders: number;
  openExceptions: number;
  openAiCost: string;
  sendPulseUtilization: string;
  backupAge: string;
  switches: {
    AI_RASPUNDE: boolean;
    AI_INREGISTREAZA_COMENZI: boolean;
  };
};

export type ConversationFilter = { state?: string; limit?: number };
export type ConversationView = {
  id: string;
  customer: string;
  phone: string;
  state: string;
  updatedAt: Date;
};
export type PendingReplyView = {
  id: string;
  conversationId: string;
  customer: string;
  inboundText: string;
  proposedText: string;
  createdAt: Date;
  kind: "reply" | "follow_up";
};
export type OperatorHandoffView = {
  id: string;
  conversationId: string;
  conversationReference: string;
  customer: string;
  latestInboundText: string;
  productName: string;
  acceptedOfferTotal: number | null;
  quantity: number | null;
  deliverySummary: string;
  reasonLabel: string;
  recommendedActionLabel: string;
  status: string;
  createdAt: Date;
};
export type PendingOrderView = {
  id: string;
  customerName: string;
  phone: string;
  address: string;
  productName: string;
  sku: string;
  quantity: number;
  unitPrice: number;
  offerTotal: number;
  createdAt: Date;
};

const OPERATOR_REASON_LABELS: Record<OperatorHandoffReasonCode, string> = {
  complaint: "Reclamație",
  human_request: "Clientul cere operator",
  context_has_attachments: "Mesaj cu atașament",
  change_order: "Modificare comandă existentă",
  logistics: "Problemă de livrare",
  collaboration: "Solicitare de colaborare",
  unsupported_language: "Limbă nesuportată",
  medical: "Întrebare sensibilă",
  order_confirmation_requires_operator: "Comandă de înregistrat manual",
  validator_failed: "Verificare produs nereușită",
  knowledge_evidence_invalid: "Dovadă factuală invalidă",
  contradictory_source: "Context contradictoriu",
  contradictory_offer: "Context contradictoriu",
  unresolved_context: "Context nerezolvat",
  unverified_origin: "Origine neverificată",
  ai_handoff: "Predare către operator",
  unknown: "Necesită verificare",
};

const OPERATOR_ACTION_LABELS: Record<RecommendedActionCode, string> = {
  review_complaint: "Revizuiește reclamația",
  take_conversation: "Preia conversația",
  review_attachment_and_reply: "Verifică atașamentul și răspunde",
  review_existing_order: "Verifică comanda existentă",
  check_delivery_status: "Verifică livrarea",
  route_to_owner: "Transmite solicitarea proprietarului",
  reply_manually: "Răspunde manual",
  review_sensitive_question: "Verifică întrebarea sensibilă",
  register_order_in_crm: "Înregistrează comanda în CRM",
  verify_product_facts_and_reply: "Verifică faptele despre produs și răspunde",
  identify_product_and_offer: "Identifică produsul și oferta",
  inspect_conversation: "Verifică discuția",
};

const HANDOFF_PREVIEW_PLACEHOLDER =
  "Mesajul conține date sensibile și nu poate fi afișat aici.";
const UNPROJECTABLE_HANDOFF_CONTENT = [
  /\b(?:str(?:ada)?|bd|bulevard(?:ul)?|alee(?:a)?|adresa|address|domiciliu|ул(?:ица)?)\b\.?/iu,
  /\b(?:sku|cod(?:ul)?(?:\s+(?:produs|produsului))?|token|secret|reasoning|chain[\s_-]*of[\s_-]*thought|internal[\s_-]*(?:analysis|reasoning)|ra(?:ț|t)ionament|gândire internă)\b/iu,
  /\b[A-Z]{1,5}[-_ ]?\d{3,}[A-Z0-9_-]*\b/iu,
  /\b[A-Za-z0-9_-]{32,}\b/u,
];

function projectHandoffPreview(value: string | null): string {
  if (value === null || value.trim().length === 0) return "—";
  if (UNPROJECTABLE_HANDOFF_CONTENT.some((pattern) => pattern.test(value))) {
    return HANDOFF_PREVIEW_PLACEHOLDER;
  }
  const redacted = redactPii(value);
  return redacted.length > 280 ? `${redacted.slice(0, 279)}…` : redacted;
}

function projectDeliveryMethod(value: string | null): string | undefined {
  if (value === null) return undefined;
  const normalized = value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/gu, "")
    .trim()
    .toLocaleLowerCase("ro-MD");
  if (normalized === "courier" || normalized === "curier") return "curier";
  if (normalized === "postal" || normalized === "posta") return "poștă";
  return undefined;
}

function maskPhone(value: string | null): string {
  if (value === null || value.length < 4) return "—";
  return `${value.slice(0, 4)}••••${value.slice(-2)}`;
}

export function createDashboardViews(
  pool: Pool,
  operational: {
    providerStatus: () => Promise<string>;
    openAiCost: () => Promise<string>;
    sendPulseUtilization: () => Promise<string>;
    backupAge: () => Promise<string>;
  },
) {
  return {
    async buildSystemStatus(): Promise<SystemStatusView> {
      const [counts, switches, providerStatus, openAiCost, sendPulseUtilization, backupAge] =
        await Promise.all([
          pool.query<{ queued_jobs: number; open_orders: number; open_exceptions: number }>(
            `SELECT
               (SELECT COUNT(*)::int FROM jobs WHERE state = 'queued') AS queued_jobs,
               (SELECT COUNT(*)::int FROM orders WHERE status NOT IN ('completed', 'cancelled')) AS open_orders,
               (SELECT COUNT(*)::int FROM exceptions WHERE status = 'open') AS open_exceptions`,
          ),
          pool.query<{ key: string; enabled: boolean }>(
            "SELECT key, enabled FROM runtime_switches",
          ),
          operational.providerStatus(),
          operational.openAiCost(),
          operational.sendPulseUtilization(),
          operational.backupAge(),
        ]);
      const row = counts.rows[0]!;
      const flags = Object.fromEntries(switches.rows.map((item) => [item.key, item.enabled]));
      return {
        providerStatus,
        queuedJobs: row.queued_jobs,
        openOrders: row.open_orders,
        openExceptions: row.open_exceptions,
        openAiCost,
        sendPulseUtilization,
        backupAge,
        switches: {
          AI_RASPUNDE: flags.AI_RASPUNDE ?? false,
          AI_INREGISTREAZA_COMENZI: flags.AI_INREGISTREAZA_COMENZI ?? false,
        },
      };
    },

    async listConversationViews(filter: ConversationFilter): Promise<ConversationView[]> {
      const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
      const result = await pool.query<{
        id: string;
        display_name: string | null;
        phone: string | null;
        state: string;
        updated_at: Date;
      }>(
        `SELECT conversation.id, contact.display_name, contact.phone,
                conversation.state, conversation.updated_at
         FROM conversations AS conversation
         LEFT JOIN contacts AS contact ON contact.id = conversation.contact_id
         WHERE ($1::text IS NULL OR conversation.state = $1)
         ORDER BY conversation.updated_at DESC
         LIMIT $2`,
        [filter.state ?? null, limit],
      );
      return result.rows.map((row) => ({
        id: row.id,
        customer: row.display_name ?? "Client necunoscut",
        phone: maskPhone(row.phone),
        state: row.state,
        updatedAt: row.updated_at,
      }));
    },

    async listPendingReplyViews(): Promise<PendingReplyView[]> {
      const candidates = await pool.query<{ id: string }>(
        `SELECT reply.id
         FROM outbound_replies AS reply
         JOIN conversations AS conversation ON conversation.id = reply.conversation_id
         WHERE reply.status = 'pending' AND conversation.state = 'AI_ACTIVE'
         ORDER BY reply.created_at ASC, reply.id ASC
         LIMIT 50`,
      );
      const views: PendingReplyView[] = [];
      for (const candidate of candidates.rows) {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const currentVersion = await readRuntimeKnowledgeVersion(client);
          const guardResult = await suppressStaleReplyAndScheduleReplacement(client, {
            replyId: candidate.id,
            currentVersion,
            now: new Date(),
          });
          if (guardResult === "fresh") {
            const result = await client.query<{
              id: string;
              conversation_id: string;
              display_name: string | null;
              inbound_text: string | null;
              body: string;
              created_at: Date;
              effect_key: string;
            }>(
              `SELECT reply.id, reply.conversation_id, contact.display_name,
                      inbound.body AS inbound_text, reply.body, reply.created_at, reply.effect_key
               FROM outbound_replies AS reply
               JOIN conversations AS conversation ON conversation.id = reply.conversation_id
               LEFT JOIN contacts AS contact ON contact.id = conversation.contact_id
               LEFT JOIN LATERAL (
                 SELECT message.body
                 FROM messages AS message
                 WHERE message.conversation_id = reply.conversation_id
                   AND message.direction = 'inbound'
                 ORDER BY message.occurred_at DESC, message.created_at DESC, message.id DESC
                 LIMIT 1
               ) AS inbound ON true
               WHERE reply.id = $1 AND reply.status = 'pending'
                 AND conversation.state = 'AI_ACTIVE'`,
              [candidate.id],
            );
            const row = result.rows[0];
            if (row !== undefined) {
              views.push({
                id: row.id,
                conversationId: row.conversation_id,
                customer: row.display_name ?? "Client necunoscut",
                inboundText: row.inbound_text ?? "—",
                proposedText: row.body,
                createdAt: row.created_at,
                kind: row.effect_key.startsWith("follow-up:") ? "follow_up" : "reply",
              });
            }
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }
      return views;
    },

    async listOperatorHandoffViews(): Promise<OperatorHandoffView[]> {
      const result = await pool.query<{
        id: string;
        conversation_id: string;
        reason_code: OperatorHandoffReasonCode;
        recommended_action_code: RecommendedActionCode;
        created_at: Date;
        customer: string | null;
        latest_inbound_text: string | null;
        product_name: string | null;
        accepted_offer_total: string | null;
        quantity: number | null;
        delivery_method: string | null;
        is_transnistria: boolean | null;
      }>(
        `SELECT current_handoff.id, current_handoff.conversation_id,
                current_handoff.reason_code, current_handoff.recommended_action_code,
                current_handoff.created_at, contact.display_name AS customer,
                latest_inbound.body AS latest_inbound_text, sales_state.product_name,
                sales_state.accepted_offer_total::text AS accepted_offer_total,
                sales_state.quantity, sales_state.delivery_method,
                sales_state.is_transnistria
         FROM (
           SELECT DISTINCT ON (handoff.conversation_id)
                  handoff.id, handoff.conversation_id, handoff.reason_code,
                  handoff.recommended_action_code, handoff.created_at
           FROM operator_handoffs AS handoff
           JOIN conversations AS conversation ON conversation.id = handoff.conversation_id
           WHERE handoff.status = 'open' AND conversation.state = 'NEEDS_OPERATOR'
           ORDER BY handoff.conversation_id, handoff.created_at DESC, handoff.id DESC
         ) AS current_handoff
         JOIN conversations AS conversation ON conversation.id = current_handoff.conversation_id
         JOIN contacts AS contact ON contact.id = conversation.contact_id
         LEFT JOIN LATERAL (
           SELECT message.body
           FROM messages AS message
           WHERE message.conversation_id = current_handoff.conversation_id
             AND message.direction = 'inbound'
           ORDER BY message.occurred_at DESC, message.created_at DESC, message.id DESC
           LIMIT 1
         ) AS latest_inbound ON TRUE
         LEFT JOIN conversation_sales_state AS sales_state
           ON sales_state.conversation_id = current_handoff.conversation_id
         ORDER BY current_handoff.created_at ASC, current_handoff.id ASC
         LIMIT 50`,
      );
      return result.rows.map((row) => ({
        id: row.id,
        conversationId: row.conversation_id,
        conversationReference: row.conversation_id.slice(0, 8),
        customer: row.customer?.trim() || "—",
        latestInboundText: projectHandoffPreview(row.latest_inbound_text),
        productName: row.product_name?.trim() || "—",
        acceptedOfferTotal: row.accepted_offer_total === null
          ? null
          : Number(row.accepted_offer_total),
        quantity: row.quantity,
        deliverySummary: [
          projectDeliveryMethod(row.delivery_method),
          row.is_transnistria === true
            ? "Transnistria"
            : row.is_transnistria === false
              ? "restul Moldovei"
              : null,
        ].filter((part): part is string => Boolean(part)).join(" · ") || "—",
        reasonLabel: OPERATOR_REASON_LABELS[row.reason_code],
        recommendedActionLabel: OPERATOR_ACTION_LABELS[row.recommended_action_code],
        status: "Deschisă",
        createdAt: row.created_at,
      }));
    },

    async listPendingOrderViews(): Promise<PendingOrderView[]> {
      const result = await pool.query<{
        id: string;
        customer_name: string | null;
        customer_phone: string | null;
        delivery_address: string | null;
        product_name: string;
        sku: string;
        quantity: number;
        unit_price: string;
        offer_total: string;
        created_at: Date;
      }>(
        `SELECT orders.id, orders.customer_name, orders.customer_phone,
                orders.delivery_address, line.product_name, line.sku, line.quantity,
                line.unit_price::text,
                COALESCE(line.offer_total, line.quantity * line.unit_price)::text AS offer_total,
                orders.created_at
         FROM orders
         JOIN order_lines AS line ON line.order_id = orders.id
         WHERE orders.status = 'pending_approval'
         ORDER BY orders.created_at ASC, orders.id ASC
         LIMIT 50`,
      );
      return result.rows.map((row) => ({
        id: row.id,
        customerName: row.customer_name ?? "Client necunoscut",
        phone: row.customer_phone ?? "—",
        address: row.delivery_address ?? "—",
        productName: row.product_name,
        sku: row.sku,
        quantity: row.quantity,
        unitPrice: Number(row.unit_price),
        offerTotal: Number(row.offer_total),
        createdAt: row.created_at,
      }));
    },
  };
}
