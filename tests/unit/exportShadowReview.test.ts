import { describe, expect, test } from "vitest";

describe("shadow review Markdown export", () => {
  test("selects one latest grounded review per conversation after the G5 cutoff", async () => {
    const module = await import("../../scripts/export-shadow-review.js").catch(
      () => undefined,
    );
    expect(module?.selectG5EligibleReviews).toBeTypeOf("function");
    if (module === undefined) return;

    const base = {
      reviewed_inbound_message_id: "inbound",
      conversation_messages: [],
      model: "gpt-6-luna",
      prompt_version: "seller-v1-shadow",
      proposed_reply: "Răspuns",
      safety_decision: { action: "reply" },
      order_draft: { status: "incomplete" },
      input_tokens: 1,
      output_tokens: 1,
      total_tokens: 2,
      hard_failure: false,
      owner_score: null,
      correction: null,
    };
    const selected = module.selectG5EligibleReviews(
      [
        {
          ...base,
          conversation_id: "conversation-a",
          created_at: "2026-10-24T20:00:00.000Z",
          proposed_reply: "prima versiune",
          source_ids: ["ad-route:approved"],
        },
        {
          ...base,
          conversation_id: "conversation-a",
          created_at: "2026-10-24T20:05:00.000Z",
          proposed_reply: "ultima versiune",
          source_ids: ["shadow-universal-rules-v1", "ad-route:approved"],
        },
        {
          ...base,
          conversation_id: "conversation-before-cutoff",
          created_at: "2026-10-24T19:00:00.000Z",
          source_ids: ["ad-route:approved"],
        },
        {
          ...base,
          conversation_id: "conversation-ungrounded",
          created_at: "2026-10-24T20:10:00.000Z",
          source_ids: ["shadow-universal-rules-v1"],
        },
      ],
      "2026-10-24T19:36:34.000Z",
      30,
    );

    expect(selected).toHaveLength(1);
    expect(selected[0]?.proposed_reply).toBe("ultima versiune");
  });

  test("renders the G5 collection verdict without exposing conversation ids", async () => {
    const module = await import("../../scripts/export-shadow-review.js").catch(
      () => undefined,
    );
    expect(module?.renderG5ShadowReviewMarkdown).toBeTypeOf("function");
    if (module === undefined) return;

    const report = module.renderG5ShadowReviewMarkdown([], {
      cutoff: "2026-10-24T19:36:34.000Z",
      requiredConversations: 30,
      outboundReplies: 0,
      orders: 0,
      failedJobs: 0,
    });

    expect(report).toContain("Grounded conversations: 0/30");
    expect(report).toContain("Cutoff: 2026-10-24T19:36:34.000Z");
    expect(report).toContain("Gate status: COLLECTING");
    expect(report).toContain("Hard failures: 0");
    expect(report).not.toContain("conversation_id");
  });

  test("redacts phone and email and exports the owner review fields", async () => {
    const module = await import("../../scripts/export-shadow-review.js").catch(
      () => undefined,
    );
    expect(module?.renderShadowReviewMarkdown).toBeTypeOf("function");
    if (module === undefined) return;

    const report = module.renderShadowReviewMarkdown([
      {
        created_at: new Date("2026-10-24T12:00:00.000Z"),
        reviewed_inbound_message_id: "inbound-1",
        conversation_messages: [],
        model: "gpt-6-luna",
        prompt_version: "seller-v1-shadow",
        proposed_reply:
          "Scrieți la ana@example.md sau sunați la +373 69 123 456.",
        source_ids: ["shadow-universal-rules-v1"],
        safety_decision: { action: "reply" },
        order_draft: { status: "incomplete" },
        input_tokens: 11,
        output_tokens: 5,
        total_tokens: 16,
        hard_failure: false,
        owner_score: null,
        correction: "Corectat după mesaj de la ana@example.md.",
      },
    ]);

    expect(report).toContain("Scrieți la [redacted-email]");
    expect(report).toContain("[redacted-phone]");
    expect(report).toContain("shadow-universal-rules-v1");
    expect(report).toContain("16");
    expect(report).toContain("Owner score");
    expect(report).not.toContain("ana@example.md");
    expect(report).not.toContain("+373 69 123 456");
  });

  test("renders ordered redacted dialogue only through the reviewed inbound", async () => {
    const module = await import("../../scripts/export-shadow-review.js").catch(
      () => undefined,
    );
    expect(module?.renderShadowReviewMarkdown).toBeTypeOf("function");
    if (module === undefined) return;

    const report = module.renderShadowReviewMarkdown([
      {
        created_at: new Date("2026-10-24T12:00:00.000Z"),
        reviewed_inbound_message_id: "inbound-target",
        conversation_messages: [
          {
            id: "inbound-target",
            direction: "inbound",
            body: "Mă interesează Crema Avocado.",
            occurred_at: new Date("2026-10-24T12:00:00.000Z"),
            created_at: new Date("2026-10-24T12:00:00.000Z"),
          },
          {
            id: "inbound-after",
            direction: "inbound",
            body: "SECRET: mesaj primit după evaluare.",
            occurred_at: new Date("2026-10-24T13:00:00.000Z"),
            created_at: new Date("2026-10-24T13:00:00.000Z"),
          },
          {
            id: "outbound-before",
            direction: "outbound",
            body: "Operator: mă găsiți la ana@example.md ```cu detalii``` +373 69 123 456",
            occurred_at: new Date("2026-10-24T11:00:00.000Z"),
            created_at: new Date("2026-10-24T11:00:00.000Z"),
          },
        ],
        model: "gpt-6-luna",
        prompt_version: "seller-v1-shadow",
        proposed_reply: "Răspuns de verificat.",
        source_ids: [],
        safety_decision: { action: "reply" },
        order_draft: { status: "incomplete" },
        input_tokens: 1,
        output_tokens: 1,
        total_tokens: 2,
        hard_failure: false,
        owner_score: null,
        correction: null,
      },
    ]);

    expect(report).toContain("### Conversation context");
    expect(report.indexOf("Magazin:")).toBeLessThan(report.indexOf("Client:"));
    expect(report).toContain("[redacted-email]");
    expect(report).toContain("[redacted-phone]");
    expect(report).toContain("``\u200b`");
    expect(report).not.toContain("ana@example.md");
    expect(report).not.toContain("+373 69 123 456");
    expect(report).not.toContain("SECRET: mesaj primit după evaluare.");
    expect(report).not.toContain("inbound-target");
    expect(report).not.toContain("outbound-before");
  });
});
