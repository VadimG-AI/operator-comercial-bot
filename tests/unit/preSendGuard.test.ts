import { describe, expect, test } from "vitest";
import type {
  SendPulseConversationReader,
  SendPulseHistoryMessage,
} from "../../src/channels/sendpulse/historyClient.js";
import type { ReplyContextAnchor } from "../../src/channels/sendpulse/preSendGuard.js";

const NOW = new Date("2026-10-28T12:00:00.000Z");
const ANCHOR_TIME = new Date("2026-10-28T11:59:00.000Z");
const approvedSource = "catalog:synthetic:1";

async function moduleUnderTest() {
  const module = await import(
    "../../src/channels/sendpulse/preSendGuard.js"
  ).catch(() => undefined);
  expect(module).toBeDefined();
  if (module === undefined) throw new Error("Pre-send guard missing");
  return module;
}

type GuardReply = {
  recipientId: string;
  text: string;
  contextAnchor?: ReplyContextAnchor;
  contextSourceIds?: string[];
};

function inbound(
  overrides: Partial<SendPulseHistoryMessage> = {},
): SendPulseHistoryMessage {
  return {
    id: "message-in",
    providerMessageId: "provider-in",
    text: "Question",
    occurredAt: ANCHOR_TIME,
    direction: "inbound",
    hasAttachments: false,
    ...overrides,
  };
}

function outbound(
  overrides: Partial<SendPulseHistoryMessage> = {},
): SendPulseHistoryMessage {
  return {
    id: "message-out",
    text: "Answer",
    occurredAt: new Date("2026-10-28T11:58:00.000Z"),
    direction: "outbound",
    hasAttachments: false,
    ...overrides,
  };
}

function reply(overrides: Partial<GuardReply> = {}): GuardReply {
  return {
    recipientId: "contact-42",
    text: "Prețul este 269 MDL. Ce nuanță doriți?",
    contextSourceIds: [approvedSource],
    contextAnchor: {
      providerMessageId: "provider-in",
      text: "Question",
      occurredAt: ANCHOR_TIME,
    },
    ...overrides,
  };
}

function replyWithoutAnchor(): GuardReply {
  return { recipientId: "contact-42", text: "Prețul este 269 MDL." };
}

function withoutProviderMessageId(
  message: SendPulseHistoryMessage,
): SendPulseHistoryMessage {
  const copy = { ...message };
  delete copy.providerMessageId;
  return copy;
}

function readerFor(
  messages: SendPulseHistoryMessage[],
  complete = true,
): SendPulseConversationReader {
  return {
    getConversationHistory: async (_contactId: string) => ({
      messages,
      complete,
    }),
  };
}

describe("SendPulse pre-send context guard", () => {
  test("agent-decides mode does not veto the AI for wording, grounding, or the anchor attachment", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([inbound({ hasAttachments: true })]),
      () => NOW,
      [approvedSource],
      true,
    );

    await expect(guard(reply({
      text: "Ce produs vă interesează?",
      contextSourceIds: [],
    }))).resolves.toEqual({ allowed: true });
  });

  test("blocks the actual edited product template even when its source metadata is approved", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);
    await expect(guard(reply({ text: "Ce produs vă interesează?" }))).resolves.toEqual({
      allowed: false, reason: "context_redundant_clarification",
    });
  });

  test.each([
    { contextSourceIds: [] },
    { contextSourceIds: ["shadow-universal-rules-v1"] },
    { contextSourceIds: ["catalog:unapproved:1"] },
  ])(
    "blocks an old proposal without approved commercial grounding: %j", async ({ contextSourceIds }) => {
      const module = await moduleUnderTest();
      const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);
      await expect(guard(reply({ contextSourceIds }))).resolves.toEqual({
        allowed: false, reason: "context_commercial_unverified",
      });
    },
  );

  test.each([
    "Da, livrăm prin curier sau prin poștă în toată Moldova, inclusiv la sate. Livrarea durează 1–3 zile lucrătoare, cu achitare la primire. Pentru 1 bucată livrarea costă 40 lei, iar de la 2 bucăți este gratuită. Câte bucăți doriți?",
    "Доставляем курьером или почтой по всей Молдове, 1–3 рабочих дня. За 1 штуку доставка 40 лей, от 2 штук бесплатно. Сколько штук хотите?",
    "Da, livrăm în toată Moldova, cu achitare la primire. Câte bucăți doriți?",
  ])("allows a playbook delivery answer without product prices: %s", async (text) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);
    await expect(guard(reply({
      text,
      contextSourceIds: ["shadow-universal-rules-v1", "seller-playbook-v2"],
    }))).resolves.toEqual({ allowed: true });
  });

  test.each([
    "Crema costă 289 lei, livrarea 40 lei. Câte bucăți doriți?",
    "2 bucăți: 470 MDL, livrare gratuită.",
    "Livrarea costă 50 lei.",
    "Цена 289 лей, доставка 40 лей.",
  ])("still blocks product prices grounded only in the playbook: %s", async (text) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);
    await expect(guard(reply({
      text,
      contextSourceIds: ["shadow-universal-rules-v1", "seller-playbook-v2"],
    }))).resolves.toEqual({ allowed: false, reason: "context_commercial_unverified" });
  });

  test("accepts a landing source created by the allowlisted product-page reader", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, []);

    await expect(guard(reply({
      contextSourceIds: ["landing:skinlook-cushion-vipabc.vercel.app/"],
    }))).resolves.toEqual({ allowed: true });
  });

  test("allows a fresh reply to exactly one matching inbound message", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound(), outbound()]), () => NOW, [approvedSource]);

    await expect(guard(reply())).resolves.toEqual({ allowed: true });
  });

  test.each([
    ["new inbound text", inbound({ id: "new-in", providerMessageId: "new-provider", text: "New question", occurredAt: new Date("2026-10-28T11:59:30.000Z") })],
    ["a message at the same timestamp but before the anchor", inbound({ id: "same-time", providerMessageId: "same-time-provider", occurredAt: ANCHOR_TIME })],
  ])("blocks when there is %s", async (_label, newerMessage) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([newerMessage, inbound(), outbound()]),
      () => NOW, [approvedSource],
    );

    await expect(guard(reply())).resolves.toEqual({
      allowed: false,
      reason: "context_changed",
    });
  });

  test("blocks without escalation when only the page wrote after the anchor", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([
        outbound({ id: "new-out", occurredAt: new Date("2026-10-28T11:59:30.000Z") }),
        inbound(),
        outbound(),
      ]),
      () => NOW, [approvedSource],
    );

    await expect(guard(reply())).resolves.toEqual({
      allowed: false,
      reason: "context_answered_by_page",
    });
  });

  test("ignores an old attachment before the current reply anchor", async () => {
    const module = await moduleUnderTest();
    const image = inbound({
      id: "old-image-message",
      providerMessageId: "old-image-provider",
      text: "Photo",
      occurredAt: new Date("2026-10-28T11:58:30.000Z"),
      hasAttachments: true,
    });
    const guard = module.createPreSendGuard(
      readerFor([inbound(), image, outbound()]),
      () => NOW,
      [approvedSource],
    );

    await expect(guard(reply())).resolves.toEqual({ allowed: true });
  });

  test("ignores an older attachment ordered after the anchor at the same timestamp", async () => {
    const module = await moduleUnderTest();
    const image = inbound({
      id: "old-same-time-image",
      providerMessageId: "old-same-time-image-provider",
      text: "Photo",
      occurredAt: ANCHOR_TIME,
      hasAttachments: true,
    });
    const guard = module.createPreSendGuard(
      readerFor([inbound(), image, outbound()]),
      () => NOW,
      [approvedSource],
    );

    await expect(guard(reply())).resolves.toEqual({ allowed: true });
  });

  test("allows a reply to a customer photo the model saw (anchor attachments are images only)", async () => {
    const module = await moduleUnderTest();
    const photo = inbound({ hasAttachments: true });
    const sameSecondPhoto = inbound({
      id: "photo-2",
      providerMessageId: "photo-2-provider",
      text: "",
      occurredAt: ANCHOR_TIME,
      hasAttachments: true,
    });
    const guard = module.createPreSendGuard(
      readerFor([photo, sameSecondPhoto, outbound()]),
      () => NOW,
      [approvedSource],
    );
    await expect(guard({ ...reply(), contextAttachmentsImageOnly: true })).resolves.toEqual({
      allowed: true,
    });
  });

  test("still blocks attachments after the anchor even when anchor attachments are images", async () => {
    const module = await moduleUnderTest();
    const later = inbound({
      id: "later",
      providerMessageId: "later-provider",
      text: "Video",
      occurredAt: new Date("2026-10-28T11:59:30.000Z"),
      hasAttachments: true,
    });
    const guard = module.createPreSendGuard(
      readerFor([later, inbound({ hasAttachments: true }), outbound()]),
      () => NOW,
      [approvedSource],
    );
    await expect(guard({ ...reply(), contextAttachmentsImageOnly: true })).resolves.toEqual({
      allowed: false,
      reason: "context_has_attachments",
    });
  });

  test.each(["on", "after"])("blocks attachments %s the anchor", async (position) => {
    const module = await moduleUnderTest();
    const image = inbound({
      id: position === "on" ? "message-in" : "image-message",
      providerMessageId: position === "on" ? "provider-in" : "image-provider",
      text: position === "on" ? "Question" : "Photo",
      occurredAt: position === "on"
        ? ANCHOR_TIME
        : new Date("2026-10-28T11:59:30.000Z"),
      hasAttachments: true,
    });
    const messages = position === "on"
      ? [image, outbound()]
      : [image, inbound(), outbound()];
    const guard = module.createPreSendGuard(readerFor(messages), () => NOW, [approvedSource]);

    await expect(guard(reply())).resolves.toEqual({
      allowed: false,
      reason: "context_has_attachments",
    });
  });

  test.each([
    ["the reader returns no snapshot", { getConversationHistory: async () => undefined }],
    ["the reader marks the snapshot incomplete", readerFor([inbound()], false)],
    ["the reader throws", { getConversationHistory: async () => { throw new Error("opaque failure"); } }],
  ])("fails closed when %s", async (_label, reader) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(reader, () => NOW, [approvedSource]);

    await expect(guard(reply())).resolves.toEqual({
      allowed: false,
      reason: "context_history_unavailable",
    });
  });

  test.each([
    ["the anchor is absent", replyWithoutAnchor()],
    ["the anchor text is empty", reply({ contextAnchor: { text: "", occurredAt: ANCHOR_TIME } })],
    ["the anchor date is invalid", reply({ contextAnchor: { text: "Question", occurredAt: new Date(Number.NaN) } })],
  ])("blocks when %s", async (_label, request) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);

    await expect(guard(request)).resolves.toEqual({
      allowed: false,
      reason: "context_anchor_missing",
    });
  });

  test("uses exact text and a timestamp within five seconds when provider ID is unavailable", async () => {
    const module = await moduleUnderTest();
    const anchorAt = new Date("2026-10-28T11:59:05.000Z");
    const message = withoutProviderMessageId(inbound());
    const guard = module.createPreSendGuard(readerFor([message]), () => NOW, [approvedSource]);

    await expect(
      guard(reply({ contextAnchor: { text: "Question", occurredAt: anchorAt } })),
    ).resolves.toEqual({ allowed: true });
  });

  test("falls back to text and time when provider ID does not identify a compatible inbound", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor([inbound()]), () => NOW, [approvedSource]);

    await expect(
      guard(reply({ contextAnchor: {
        providerMessageId: "stale-provider-id",
        text: "Question",
        occurredAt: ANCHOR_TIME,
      } })),
    ).resolves.toEqual({ allowed: true });
  });

  test.each([
    ["no inbound message matches", []],
    ["two inbound messages match", [
      { ...withoutProviderMessageId(inbound()), id: "one" },
      { ...withoutProviderMessageId(inbound()), id: "two" },
    ]],
  ])("blocks when %s", async (_label, messages) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(readerFor(messages), () => NOW, [approvedSource]);
    const request = reply({
      contextAnchor: { text: "Question", occurredAt: ANCHOR_TIME },
    });

    await expect(guard(request)).resolves.toEqual({
      allowed: false,
      reason: "context_anchor_missing",
    });
  });

  test("rejects an ID match whose timestamp differs by more than five seconds", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([inbound({ text: "Different", occurredAt: new Date("2026-10-28T11:59:06.000Z") })]),
      () => NOW, [approvedSource],
    );

    await expect(guard(reply())).resolves.toEqual({
      allowed: false,
      reason: "context_anchor_missing",
    });
  });

  test.each([
    ["is at least 24 hours old", new Date("2026-10-27T12:00:00.000Z")],
    ["is more than five seconds in the future", new Date("2026-10-28T12:00:05.001Z")],
  ])("blocks when the actual anchor %s", async (_label, occurredAt) => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([inbound({ occurredAt })]),
      () => NOW, [approvedSource],
    );
    const request = reply({
      contextAnchor: { providerMessageId: "provider-in", text: "Question", occurredAt },
    });

    await expect(guard(request)).resolves.toEqual({
      allowed: false,
      reason: "context_window_expired",
    });
  });

  test("does not include message text or IDs in block reasons", async () => {
    const module = await moduleUnderTest();
    const guard = module.createPreSendGuard(
      readerFor([inbound({ hasAttachments: true })]),
      () => NOW, [approvedSource],
    );

    const result = await guard(reply());
    expect(JSON.stringify(result)).not.toContain("Question");
    expect(JSON.stringify(result)).not.toContain("provider-in");
    expect(result).toEqual({ allowed: false, reason: "context_has_attachments" });
  });
});
