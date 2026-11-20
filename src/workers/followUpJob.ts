import type { Pool } from "pg";

import { deriveConversationState } from "../ai/conversationState.js";
import { resolveRuntimeContext, type RuntimeKnowledge } from "../ai/runtimeKnowledge.js";
import { isFollowUpEligibleStage, type SellerV3Stage } from "../ai/salesStage.js";
import type { SendPulseHistoryMessage } from "../channels/sendpulse/historyClient.js";
import { FOLLOW_UP_EFFECT_PREFIX } from "../channels/sendpulse/outboundService.js";
import type { JobRecord } from "../queue/types.js";
import { chisinauStamp, decideSellerV3, type CatalogLine, type SellerV3Client, type SellerV3Input } from "../ai/sellerV3.js";

// Revenirile decise de proprietar la 03.11.2026: la 2 ore și la 23 de ore după ultimul mesaj
// al clientului (Meta permite mesaje fără etichetă numai în 24 de ore).
export const FOLLOW_UP_DELAYS_MS = [2 * 3600_000, 23 * 3600_000] as const;
const MESSAGING_WINDOW_MS = 23.75 * 3600_000;
// Un mesaj al paginii trimis la cel puțin 20 de minute după client este deja o revenire.
const OTHER_FOLLOW_UP_GAP_MS = 20 * 60_000;
const META_SYSTEM_NOTE =
  /took over this chat|transferred this chat|ии-агент|ai agent|ответил\(-а\) на объявление|replied to (?:an|your) ad|вы отвечаете на комментарий|добавлен автоматически/iu;

const DECLINE =
  /^\s*(?:nu|нет)\s*[.!]*\s*$|la momentul dat nu|nu acum|nu doresc|nu vreau|nu am nevoie|nu,?\s*mul[țt]umesc|mul[țt]umesc,?\s*nu\b|m-am r[ăa]zg[âa]ndit|пока нет|я передумал|я передумала|нет,?\s*спасибо|спасибо,?\s*нет|не надо|не нужно|не хочу/iu;

type FollowUpPayload = { inboundMessageId: string; step: 1 | 2 };

type InboundRow = {
  id: string;
  conversation_id: string;
  provider: string;
  channel: string;
  raw_payload: unknown;
  occurred_at: Date;
  state: string;
  sales_stage: SellerV3Stage | null;
};

function payloadFor(job: JobRecord): FollowUpPayload {
  if (job.jobType !== "FOLLOW_UP") throw new Error(`Unsupported job type: ${job.jobType}`);
  const payload = job.payload as Partial<FollowUpPayload> | null;
  if (
    typeof payload?.inboundMessageId !== "string" ||
    (payload.step !== 1 && payload.step !== 2)
  ) {
    throw new Error("Invalid FOLLOW_UP payload");
  }
  return { inboundMessageId: payload.inboundMessageId, step: payload.step };
}

export function followUpText(language: "RO" | "RU", step: 1 | 2, product: string | undefined): string {
  if (language === "RU") {
    // Denumirile din catalog sunt numai în română; în rusă nu le amestecăm în text.
    return step === 1
      ? "Возвращаюсь по поводу вашего запроса. Предложение ещё действует. Оформим заказ?"
      : "Ещё раз по поводу вашего запроса: если есть вопросы, с радостью отвечу. Оформим заказ?";
  }
  const subject = product ?? "produsul care v-a interesat";
  return step === 1
    ? `Revin privind ${subject}. Oferta este încă activă. Doriți să plasăm comanda?`
    : `Revin încă o dată privind ${subject}. Dacă aveți întrebări, vă răspund cu plăcere. Doriți să plasăm comanda?`;
}

export function createFollowUpJobHandler(options: {
  pool: Pool;
  knowledge: RuntimeKnowledge;
  enabled: () => Promise<boolean>;
  replyMode: "approval" | "live";
  knowledgeVersion?: string;
  pageMessages?: (contactId: string) => Promise<SendPulseHistoryMessage[]>;
  now?: () => Date;
  sellerV3?: { client: SellerV3Client; playbook: string; catalog: CatalogLine[] };
}) {
  const now = options.now ?? (() => new Date());
  const knowledgeVersion = options.knowledgeVersion ?? "legacy";
  return async (job: JobRecord): Promise<string> => {
    const { inboundMessageId, step } = payloadFor(job);
    const skip = (reason: string) => `follow-up:${step}:skipped:${reason}:${inboundMessageId}`;
    if (!(await options.enabled())) return skip("ai_off");

    const found = await options.pool.query<InboundRow>(
      `SELECT message.id, message.conversation_id, message.provider, message.channel,
              message.raw_payload,
              message.occurred_at, conversation.state, conversation.sales_stage
       FROM messages AS message
       JOIN conversations AS conversation ON conversation.id = message.conversation_id
       WHERE message.id = $1 AND message.direction = 'inbound'`,
      [inboundMessageId],
    );
    const inbound = found.rows[0];
    if (inbound === undefined) return skip("missing");
    if (inbound.sales_stage !== null && !isFollowUpEligibleStage(inbound.sales_stage)) {
      return skip("stage_ineligible");
    }
    if (inbound.provider !== "meta") return skip("provider");
    if (inbound.state !== "AI_ACTIVE") return skip("not_ai_active");
    if (now().getTime() - inbound.occurred_at.getTime() >= MESSAGING_WINDOW_MS) {
      return skip("window");
    }
    const contactId = (inbound.raw_payload as { providerContactId?: unknown } | null)
      ?.providerContactId;
    if (typeof contactId !== "string" || contactId.length === 0) return skip("contact");

    const newer = await options.pool.query(
      `SELECT 1 FROM messages
       WHERE conversation_id = $1 AND direction = 'inbound' AND occurred_at > $2
       LIMIT 1`,
      [inbound.conversation_id, inbound.occurred_at],
    );
    if (newer.rowCount !== 0) return skip("client_replied");

    const earlier = await options.pool.query<{ effect_key: string; status: string }>(
      `SELECT effect_key, status FROM outbound_replies WHERE effect_key LIKE $1`,
      [`${FOLLOW_UP_EFFECT_PREFIX}${inboundMessageId}:%`],
    );
    if (step === 1 && earlier.rowCount !== 0) return skip("already_prepared");
    if (
      step === 2 &&
      !earlier.rows.some(
        (row) => row.effect_key.endsWith(":1") && row.status === "sent",
      )
    ) {
      return skip("first_not_sent");
    }

    // Revenim numai după ce clientul a primit un răspuns de la pagină (al nostru sau al reclamei).
    const ourReply = await options.pool.query(
      `SELECT 1 FROM outbound_replies
       WHERE conversation_id = $1 AND status = 'sent' AND sent_at > $2 LIMIT 1`,
      [inbound.conversation_id, inbound.occurred_at],
    );
    let answered = ourReply.rowCount !== 0;
    if (options.pageMessages !== undefined) {
      let page: SendPulseHistoryMessage[] = [];
      try {
        page = await options.pageMessages(contactId);
      } catch {
        page = [];
      }
      const ours = await options.pool.query<{ provider_message_id: string }>(
        `SELECT provider_message_id FROM outbound_replies
         WHERE conversation_id = $1 AND channel = $2
           AND status = 'sent' AND provider_message_id IS NOT NULL`,
        [inbound.conversation_id, inbound.channel],
      );
      const ourIds = new Set(ours.rows.map((row) => row.provider_message_id));
      const after = page.filter(
        (message) =>
          message.occurredAt.getTime() > inbound.occurred_at.getTime() &&
          !META_SYSTEM_NOTE.test(message.text ?? ""),
      );
      answered = answered || after.length > 0;
      // Cineva (operator sau altă automatizare) a revenit deja la client: nu trimitem a doua oară.
      const someoneFollowedUp = after.some(
        (message) =>
          message.occurredAt.getTime() - inbound.occurred_at.getTime() >= OTHER_FOLLOW_UP_GAP_MS &&
          !ourIds.has(message.providerMessageId ?? ""),
      );
      if (someoneFollowedUp) return skip("followed_up_by_page");
    }
    if (!answered) return skip("unanswered");

    const history = await options.pool.query<{
      direction: "inbound" | "outbound";
      body: string | null;
      ad_id: string | null;
      occurred_at: Date;
    }>(
      `SELECT direction, body, raw_payload->'referral'->>'ad_id' AS ad_id, occurred_at
       FROM messages WHERE conversation_id = $1
       ORDER BY occurred_at, created_at, id`,
      [inbound.conversation_id],
    );
    const messages = history.rows.map((row) => ({
      role: row.direction === "inbound" ? ("customer" as const) : ("assistant" as const),
      text: row.body ?? "",
    }));
    const latestCustomerText =
      [...history.rows].reverse().find((row) => row.direction === "inbound")?.body ?? "";
    const facts = deriveConversationState({ messages, knownOrder: {} });
    // Refuzul determinist rămâne hard stop și cu v3; eligibilitatea semantică o judecă modelul.
    if (facts.signals.purchaseDecline || DECLINE.test(latestCustomerText)) {
      return skip("declined");
    }
    const ordered = await options.pool.query(
      `SELECT 1 FROM outbound_replies
       WHERE conversation_id = $1 AND status = 'sent'
         AND COALESCE(approved_body, body) ~* '(comanda a fost înregistrată|заказ оформлен)'
       LIMIT 1`,
      [inbound.conversation_id],
    );
    if (ordered.rowCount !== 0) return skip("ordered");

    const adId = [...history.rows].reverse().find((row) => row.ad_id !== null)?.ad_id ?? undefined;
    const runtime = resolveRuntimeContext(
      messages,
      options.knowledge,
      adId === undefined ? {} : { adId },
    );
    const product = runtime.knownOrder.productName;
    let text: string;
    if (options.sellerV3 !== undefined) {
      let page: SendPulseHistoryMessage[] = [];
      try {
        page = options.pageMessages === undefined ? [] : await options.pageMessages(contactId);
      } catch {
        page = [];
      }
      const local = history.rows.map((row) => ({
        at: row.occurred_at.getTime(),
        role: row.direction === "inbound" ? ("client" as const) : ("pagina" as const),
        text: row.body ?? "",
      }));
      const known = new Set(local.filter((row) => row.role === "pagina").map((row) => row.text.trim()));
      const fromPage = page
        .filter((message) => !META_SYSTEM_NOTE.test(message.text ?? "") && (message.text ?? "").trim().length > 0)
        .filter((message) => !known.has((message.text ?? "").trim()))
        .map((message) => ({ at: message.occurredAt.getTime(), role: "pagina" as const, text: message.text ?? "" }));
      const v3Input: SellerV3Input = {
        messages: [...local, ...fromPage]
          .sort((left, right) => left.at - right.at)
          .map(({ role, text: body, at }) => ({ role, text: body, at: chisinauStamp(new Date(at)) })),
        playbook: options.sellerV3.playbook,
        catalog: options.sellerV3.catalog,
        followUpStep: step,
      };
      const result = await decideSellerV3(options.sellerV3.client, v3Input);
      if (result.issues.length > 0) return skip("ai_rejected");
      if (result.decision.action !== "reply") return skip(`ai_${result.decision.action}`);
      text = result.decision.replyText.trim();
    } else {
      if (typeof product !== "string" || product.trim().length === 0) return skip("no_product");
      text = followUpText(facts.language, step, product.trim());
    }

    if (!(await options.enabled())) return skip("ai_off");
    const client = await options.pool.connect();
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      const skipAndRollback = async (reason: string): Promise<string> => {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return skip(reason);
      };

      const current = await client.query<InboundRow>(
        `SELECT message.id, message.conversation_id, message.provider, message.channel,
                message.raw_payload,
                message.occurred_at, conversation.state, conversation.sales_stage
         FROM messages AS message
         JOIN conversations AS conversation ON conversation.id = message.conversation_id
         WHERE message.id = $1 AND message.direction = 'inbound'
         FOR UPDATE OF conversation`,
        [inboundMessageId],
      );
      const currentInbound = current.rows[0];
      if (currentInbound === undefined) return await skipAndRollback("missing");
      if (
        currentInbound.sales_stage !== null &&
        !isFollowUpEligibleStage(currentInbound.sales_stage)
      ) {
        return await skipAndRollback("stage_ineligible");
      }
      if (currentInbound.provider !== "meta") return await skipAndRollback("provider");
      if (currentInbound.state !== "AI_ACTIVE") return await skipAndRollback("not_ai_active");
      if (now().getTime() - currentInbound.occurred_at.getTime() >= MESSAGING_WINDOW_MS) {
        return await skipAndRollback("window");
      }
      const currentContactId = (currentInbound.raw_payload as { providerContactId?: unknown } | null)
        ?.providerContactId;
      if (typeof currentContactId !== "string" || currentContactId.length === 0) {
        return await skipAndRollback("contact");
      }

      const latestInbound = await client.query(
        `SELECT 1 FROM messages
         WHERE conversation_id = $1 AND direction = 'inbound' AND occurred_at > $2
         LIMIT 1`,
        [currentInbound.conversation_id, currentInbound.occurred_at],
      );
      if (latestInbound.rowCount !== 0) return await skipAndRollback("client_replied");

      const finalEarlier = await client.query<{ effect_key: string; status: string }>(
        `SELECT effect_key, status FROM outbound_replies WHERE effect_key LIKE $1`,
        [`${FOLLOW_UP_EFFECT_PREFIX}${inboundMessageId}:%`],
      );
      if (step === 1 && finalEarlier.rowCount !== 0) {
        return await skipAndRollback("already_prepared");
      }
      if (
        step === 2 &&
        !finalEarlier.rows.some(
          (row) => row.effect_key.endsWith(":1") && row.status === "sent",
        )
      ) {
        return await skipAndRollback("first_not_sent");
      }

      const finalAnswer = await client.query(
        `SELECT 1 FROM outbound_replies
         WHERE conversation_id = $1 AND status = 'sent' AND sent_at > $2 LIMIT 1`,
        [currentInbound.conversation_id, currentInbound.occurred_at],
      );
      if (!answered && finalAnswer.rowCount === 0) {
        return await skipAndRollback("unanswered");
      }
      const finalOrder = await client.query(
        `SELECT 1 FROM outbound_replies
         WHERE conversation_id = $1 AND status = 'sent'
           AND COALESCE(approved_body, body) ~* '(comanda a fost înregistrată|заказ оформлен)'
         LIMIT 1`,
        [currentInbound.conversation_id],
      );
      if (finalOrder.rowCount !== 0) return await skipAndRollback("ordered");
      if (facts.signals.purchaseDecline || DECLINE.test(latestCustomerText)) {
        return await skipAndRollback("declined");
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO outbound_replies
           (conversation_id, recipient_id, body, channel, effect_key, knowledge_version)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (effect_key) DO NOTHING
         RETURNING id`,
        [
          currentInbound.conversation_id,
          currentContactId,
          text,
          currentInbound.channel,
          `${FOLLOW_UP_EFFECT_PREFIX}${inboundMessageId}:${step}`,
          knowledgeVersion,
        ],
      );
      const replyId = inserted.rows[0]?.id;
      if (replyId === undefined) {
        await client.query("COMMIT");
        transactionOpen = false;
        return skip("duplicate");
      }
      if (options.replyMode === "live") {
        await client.query(
          `INSERT INTO jobs (job_type, payload, effect_key, next_attempt_at)
           VALUES ('SEND_REPLY', $1::jsonb, $2, now())
           ON CONFLICT (effect_key) DO NOTHING`,
          [JSON.stringify({ replyId }), `send-reply:${replyId}`],
        );
      }
      await client.query("COMMIT");
      transactionOpen = false;
      return `follow-up:${step}:prepared:${replyId}`;
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK");
        transactionOpen = false;
      }
      throw error;
    } finally {
      client.release();
    }
  };
}

// Programează cele două reveniri pentru ultimul mesaj al clientului; cele vechi se opresc singure,
// pentru că jobul verifică dacă a venit între timp alt mesaj.
export async function scheduleFollowUps(
  query: (text: string, values: unknown[]) => Promise<unknown>,
  inboundMessageId: string,
  occurredAt: Date,
): Promise<void> {
  for (const [index, delay] of FOLLOW_UP_DELAYS_MS.entries()) {
    const step = index + 1;
    await query(
      `INSERT INTO jobs (job_type, state, payload, effect_key, next_attempt_at)
       VALUES ('FOLLOW_UP', 'queued', $1::jsonb, $2, $3)
       ON CONFLICT (effect_key) DO NOTHING`,
      [
        JSON.stringify({ inboundMessageId, step }),
        `follow-up-check:${inboundMessageId}:${step}`,
        new Date(occurredAt.getTime() + delay),
      ],
    );
  }
}
