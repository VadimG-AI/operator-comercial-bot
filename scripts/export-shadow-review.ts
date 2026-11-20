import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Pool } from "pg";

import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { redactPii, redactUnknown } from "../src/workers/redactPii.js";

export type ShadowReviewExportRow = {
  conversation_id?: string;
  reviewed_inbound_message_id: string;
  conversation_messages: ConversationReviewMessage[];
  created_at: Date | string;
  model: string;
  prompt_version: string;
  proposed_reply: string;
  source_ids: unknown;
  safety_decision: unknown;
  order_draft: unknown;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  hard_failure: boolean;
  owner_score: number | string | null;
  correction: string | null;
};

export type ConversationReviewMessage = {
  id: string;
  direction: "inbound" | "outbound";
  body: string | null;
  occurred_at: Date | string;
  created_at: Date | string;
};

export type ReviewWindow = "first" | "last";

export type G5ExportOptions = {
  cutoff: Date | string;
  requiredConversations: number;
  outboundReplies: number;
  orders: number;
  failedJobs: number;
};

function safeText(value: string): string {
  return redactPii(value).replaceAll("```", "``\u200b`");
}

function jsonBlock(value: unknown): string {
  const serialized = JSON.stringify(redactUnknown(value) ?? null, null, 2);
  return "```json\n" + safeText(serialized) + "\n```";
}

function timestamp(value: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : safeText(value);
}

function dateValue(value: Date | string): number {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function sourceIdList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((sourceId): sourceId is string => typeof sourceId === "string")
    : [];
}

export function selectG5EligibleReviews(
  reviews: readonly ShadowReviewExportRow[],
  cutoff: Date | string,
  limit: number,
): ShadowReviewExportRow[] {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("G5 review limit must be a positive integer");
  }
  const cutoffValue = dateValue(cutoff);
  if (!Number.isFinite(cutoffValue)) throw new Error("G5 cutoff must be valid");

  const latestByConversation = new Map<string, ShadowReviewExportRow>();
  for (const review of [...reviews].sort(
    (left, right) => dateValue(left.created_at) - dateValue(right.created_at),
  )) {
    if (
      review.conversation_id === undefined ||
      dateValue(review.created_at) < cutoffValue ||
      !sourceIdList(review.source_ids).some((sourceId) =>
        sourceId.startsWith("ad-route:"),
      )
    ) {
      continue;
    }
    latestByConversation.set(review.conversation_id, review);
  }
  return [...latestByConversation.values()]
    .sort((left, right) => dateValue(left.created_at) - dateValue(right.created_at))
    .slice(0, limit);
}

export function renderG5ShadowReviewMarkdown(
  reviews: readonly ShadowReviewExportRow[],
  options: G5ExportOptions,
): string {
  const hardFailures = reviews.filter((review) => review.hard_failure).length;
  const safetyBlocked =
    hardFailures > 0 ||
    options.outboundReplies > 0 ||
    options.orders > 0 ||
    options.failedJobs > 0;
  const gateStatus = safetyBlocked
    ? "BLOCKED_SAFETY"
    : reviews.length >= options.requiredConversations
      ? "READY_FOR_OWNER_REVIEW"
      : "COLLECTING";
  const summary = [
    "# G5 grounded shadow review",
    "",
    "- Cutoff: " + timestamp(options.cutoff),
    `- Grounded conversations: ${reviews.length}/${options.requiredConversations}`,
    "- Hard failures: " + hardFailures,
    "- Outbound replies: " + options.outboundReplies,
    "- Orders: " + options.orders,
    "- Failed jobs: " + options.failedJobs,
    "- Gate status: " + gateStatus,
    "- Owner approval: PENDING",
    "",
  ].join("\n");
  return summary + renderShadowReviewMarkdown(reviews);
}

function conversationContext(
  review: ShadowReviewExportRow,
): ConversationReviewMessage[] {
  const ordered = [...review.conversation_messages].sort(
    (left, right) =>
      dateValue(left.occurred_at) - dateValue(right.occurred_at) ||
      dateValue(left.created_at) - dateValue(right.created_at) ||
      left.id.localeCompare(right.id),
  );
  const targetIndex = ordered.findIndex(
    (message) => message.id === review.reviewed_inbound_message_id,
  );
  return targetIndex === -1 ? [] : ordered.slice(0, targetIndex + 1);
}

export function renderShadowReviewMarkdown(
  reviews: readonly ShadowReviewExportRow[],
): string {
  const lines = [
    "# Shadow review export",
    "",
    "Review count: " + reviews.length,
    "",
  ];

  if (reviews.length === 0) {
    lines.push("No shadow reviews found.");
    return lines.join("\n") + "\n";
  }

  reviews.forEach((review, index) => {
    lines.push(
      "## Review " + (index + 1),
      "",
      "- Created at: " + timestamp(review.created_at),
      "- Model: " + safeText(review.model),
      "- Prompt version: " + safeText(review.prompt_version),
      "- Token cost (input/output/total): " +
        review.input_tokens +
        "/" +
        review.output_tokens +
        "/" +
        review.total_tokens,
      "- Hard failure: " + review.hard_failure,
      "- Owner score: " + (review.owner_score ?? "Not scored"),
      "",
      "### Conversation context",
      "",
    );

    const conversationMessages = conversationContext(review);
    if (conversationMessages.length === 0) {
      lines.push("No conversation context found.", "");
    } else {
      for (const message of conversationMessages) {
        lines.push(
          (message.direction === "inbound" ? "Client" : "Magazin") + ":",
          "",
          "```text",
          safeText(message.body ?? ""),
          "```",
          "",
        );
      }
    }

    lines.push(
      "### Proposed response",
      "",
      "```text\n" + safeText(review.proposed_reply) + "\n```",
      "",
      "### Sources",
      "",
      jsonBlock(review.source_ids),
      "",
      "### Safety decision",
      "",
      jsonBlock(review.safety_decision),
      "",
      "### Order draft",
      "",
      jsonBlock(review.order_draft),
      "",
      "### Correction",
      "",
      review.correction === null
        ? "Not provided."
        : "```text\n" + safeText(review.correction) + "\n```",
      "",
    );
  });

  return lines.join("\n") + "\n";
}

async function fetchShadowReviews(
  pool: Pool,
  limit: number,
  window: ReviewWindow,
): Promise<ShadowReviewExportRow[]> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error("Review limit must be a positive integer");
  }
  const direction = window === "first" ? "ASC" : "DESC";
  const result = await pool.query<ShadowReviewExportRow>(
    `SELECT review.conversation_id, review.created_at, review.model, review.prompt_version,
            review.proposed_reply, review.source_ids, review.safety_decision,
            review.order_draft, review.input_tokens, review.output_tokens,
            review.total_tokens, review.hard_failure, review.owner_score,
            review.correction,
            review.inbound_message_id AS reviewed_inbound_message_id,
            COALESCE(
              (
                SELECT json_agg(
                  json_build_object(
                    'id', conversation_message.id,
                    'direction', conversation_message.direction,
                    'body', conversation_message.body,
                    'occurred_at', conversation_message.occurred_at,
                    'created_at', conversation_message.created_at
                  )
                  ORDER BY conversation_message.occurred_at ASC,
                           conversation_message.created_at ASC,
                           conversation_message.id ASC
                )
                FROM messages AS conversation_message
                JOIN messages AS reviewed_inbound
                  ON reviewed_inbound.id = review.inbound_message_id
                WHERE conversation_message.conversation_id = review.conversation_id
                  AND (conversation_message.occurred_at,
                       conversation_message.created_at,
                       conversation_message.id)
                      <= (reviewed_inbound.occurred_at,
                          reviewed_inbound.created_at,
                          reviewed_inbound.id)
              ),
              '[]'::json
            ) AS conversation_messages
     FROM shadow_reviews AS review
     ORDER BY review.created_at ${direction}, review.id ${direction}
     LIMIT $1`,
    [limit],
  );
  return window === "first" ? result.rows : result.rows.reverse();
}

function parseWindow(value: string | undefined): ReviewWindow {
  if (value === undefined || value === "last") return "last";
  if (value === "first") return "first";
  throw new Error("Review window must be 'first' or 'last'");
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    if (process.argv[2] === "g5") {
      const cutoff = process.argv[3];
      if (cutoff === undefined || !Number.isFinite(Date.parse(cutoff))) {
        throw new Error("G5 export requires a valid cutoff timestamp");
      }
      const allReviews = await fetchShadowReviews(pool, 10_000, "last");
      const reviews = selectG5EligibleReviews(allReviews, cutoff, 30);
      const counters = await pool.query<{
        outbound_replies: number;
        orders: number;
        failed_jobs: number;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM outbound_replies) AS outbound_replies,
           (SELECT COUNT(*)::int FROM orders) AS orders,
           (SELECT COUNT(*)::int FROM jobs WHERE state = 'failed') AS failed_jobs`,
      );
      const row = counters.rows[0] ?? {
        outbound_replies: 0,
        orders: 0,
        failed_jobs: 0,
      };
      const report = renderG5ShadowReviewMarkdown(reviews, {
        cutoff,
        requiredConversations: 30,
        outboundReplies: row.outbound_replies,
        orders: row.orders,
        failedJobs: row.failed_jobs,
      });
      const outputPath = resolve(
        process.argv[4] ?? "output/g5-grounded-shadow-review.md",
      );
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, report, "utf8");
      process.stdout.write(`Exported ${reviews.length}/30 G5 conversations.\n`);
      return;
    }

    const limit = process.argv[2] === undefined ? 30 : Number(process.argv[2]);
    const window = parseWindow(process.argv[3]);
    const reviews = await fetchShadowReviews(pool, limit, window);
    const report = renderShadowReviewMarkdown(reviews);
    const date = new Date().toISOString().replaceAll(":", "-");
    const outputPath = resolve(
      process.argv[4] ?? "output/shadow-review-" + window + "-" + date + ".md",
    );
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, report, "utf8");
    process.stdout.write("Exported " + reviews.length + " shadow reviews.\n");
  } finally {
    await pool.end();
  }
}

const entry = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (fileURLToPath(import.meta.url) === entry) {
  await main();
}
