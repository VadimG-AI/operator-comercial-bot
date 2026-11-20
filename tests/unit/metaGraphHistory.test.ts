import { describe, expect, test } from "vitest";

import { createMetaGraphConversationReader } from "../../src/channels/meta/graphHistory.js";
import type { SendPulseConversationReader } from "../../src/channels/sendpulse/historyClient.js";
import { createPreSendGuard } from "../../src/channels/sendpulse/preSendGuard.js";

const pageId = "659467690591370";
const anchorTime = new Date("2026-11-03T09:34:38.920Z");

const localReader: SendPulseConversationReader = {
  async getConversationHistory() {
    return {
      complete: true,
      messages: [
        {
          id: "local-1",
          providerMessageId: "m_client",
          text: "Pret?",
          occurredAt: anchorTime,
          direction: "inbound",
          hasAttachments: false,
        },
      ],
    };
  },
};

function graphFetch(messages: unknown[], status = 200): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    expect(url).toContain(`/${pageId}/conversations`);
    expect(url).toContain("user_id=psid-1");
    return new Response(JSON.stringify(status === 200 ? { data: [{ messages: { data: messages } }] } : { error: { code: 100 } }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

const config = { pageId, pageAccessToken: "token", graphVersion: "v21.0" };

describe("Meta pre-send history read from Graph", () => {
  test("adds page messages that never arrived as echoes, newest first", async () => {
    const reader = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([
        { id: "m_auto2", from: { id: pageId }, created_time: "2026-11-03T09:34:43+0000", message: "Your AI agent transferred this chat to you." },
        { id: "m_auto1", from: { id: pageId }, created_time: "2026-11-03T09:34:41+0000", message: "Cremă facială cu retinol…" },
        { id: "m_client", from: { id: "psid-1" }, created_time: "2026-11-03T09:34:38+0000", message: "Pret?" },
        { id: "m_hello", from: { id: pageId }, created_time: "2026-11-03T09:34:37+0000", message: "Salut, Natalia!" },
      ]),
    });

    const snapshot = await reader.getConversationHistory("psid-1");

    expect(snapshot?.complete).toBe(true);
    expect(snapshot?.messages.map((message) => [message.providerMessageId, message.direction])).toEqual([
      ["m_auto2", "outbound"],
      ["m_auto1", "outbound"],
      ["m_client", "inbound"],
      ["m_hello", "outbound"],
    ]);
  });

  test("extracts the landing URL from a Meta shared-link redirect", async () => {
    const landing = "https://skinlook-cushion-vipabc.vercel.app/";
    const reader = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([
        {
          id: "m_ad_card",
          from: { id: pageId },
          created_time: "2026-11-03T09:34:37+0000",
          message: "Fond de ten Air Cushion VIPABC",
          shares: { data: [{ link: `https://l.facebook.com/l.php?u=${encodeURIComponent(landing)}&h=demo` }] },
        },
      ]),
    });

    const snapshot = await reader.getConversationHistory("psid-1");

    expect(snapshot?.messages[1]?.text).toContain(`Link produs: ${landing}`);
  });

  test("blocks our reply when the ad already answered after the client's message", async () => {
    const reader = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([
        { id: "m_auto1", from: { id: pageId }, created_time: "2026-11-03T09:34:41+0000", message: "Cremă facială cu retinol…" },
        { id: "m_client", from: { id: "psid-1" }, created_time: "2026-11-03T09:34:38+0000", message: "Pret?" },
      ]),
    });
    const guard = createPreSendGuard(reader, () => new Date("2026-11-03T09:36:00Z"), ["ad-route:1"]);

    const result = await guard({
      recipientId: "psid-1",
      text: "Prețul este: 1 buc – 330 lei",
      contextAnchor: { providerMessageId: "m_client", text: "Pret?", occurredAt: anchorTime },
      contextSourceIds: ["ad-route:1"],
    });

    expect(result).toEqual({ allowed: false, reason: "context_answered_by_page" });
  });

  test("allows the reply when nobody answered after the client", async () => {
    const reader = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([
        { id: "m_client", from: { id: "psid-1" }, created_time: "2026-11-03T09:34:38+0000", message: "Pret?" },
        { id: "m_hello", from: { id: pageId }, created_time: "2026-11-03T09:34:37+0000", message: "Salut!" },
      ]),
    });
    const guard = createPreSendGuard(reader, () => new Date("2026-11-03T09:36:00Z"), ["ad-route:1"]);

    const result = await guard({
      recipientId: "psid-1",
      text: "Prețul este: 1 buc – 330 lei",
      contextAnchor: { providerMessageId: "m_client", text: "Pret?", occurredAt: anchorTime },
      contextSourceIds: ["ad-route:1"],
    });

    expect(result).toEqual({ allowed: true });
  });

  test("falls back to the local history when Graph fails", async () => {
    const reader = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([], 400),
    });

    const snapshot = await reader.getConversationHistory("psid-1");

    expect(snapshot?.messages.map((message) => message.id)).toEqual(["local-1"]);
  });

  test("a follow-up ignores page messages but stops when the client wrote", async () => {
    const pageOnly = createMetaGraphConversationReader(config, localReader, {
      fetchImpl: graphFetch([
        { id: "m_ours", from: { id: pageId }, created_time: "2026-11-03T09:36:18+0000", message: "Prețul este: …" },
        { id: "m_client", from: { id: "psid-1" }, created_time: "2026-11-03T09:34:38+0000", message: "Pret?" },
      ]),
    });
    const later = () => new Date("2026-11-03T11:40:00Z");
    const followUp = {
      recipientId: "psid-1",
      text: "Revin privind crema. Oferta este încă activă. Doriți să plasăm comanda?",
      contextAnchor: { providerMessageId: "m_client", text: "Pret?", occurredAt: anchorTime },
      contextSourceIds: [],
      followUp: true,
    };

    expect(await createPreSendGuard(pageOnly, later, [])(followUp)).toEqual({ allowed: true });

    const clientWrote: SendPulseConversationReader = {
      async getConversationHistory() {
        const base = await localReader.getConversationHistory("psid-1");
        return {
          complete: true,
          messages: [
            { id: "local-2", providerMessageId: "m_client2", text: "Mulțumesc", occurredAt: new Date("2026-11-03T10:00:00Z"), direction: "inbound", hasAttachments: false },
            ...base!.messages,
          ],
        };
      },
    };
    expect(await createPreSendGuard(clientWrote, later, [])(followUp)).toEqual({
      allowed: false,
      reason: "context_changed",
    });
  });
});
