import { describe, expect, test } from "vitest";

import { createInstagramGraphConversationReader } from "../../src/channels/instagram/graphHistory.js";
import type {
  SendPulseConversationReader,
  SendPulseHistorySnapshot,
} from "../../src/channels/sendpulse/historyClient.js";

const config = {
  pageId: "page-1",
  businessId: "ig-business-1",
  pageAccessToken: "page-token",
  graphVersion: "v21.0",
};
const contactId = "igsid-1";
const anchorTime = new Date("2026-11-03T09:34:38.920Z");

function localHistoryReader(
  messages: unknown[] = [],
  complete = true,
): SendPulseConversationReader {
  return {
    async getConversationHistory() {
      return { complete, messages } as unknown as SendPulseHistorySnapshot;
    },
  };
}

function graphDocument(messages: unknown[]): unknown {
  return { data: [{ id: "conversation-1", messages: { data: messages } }] };
}

function graphResponse(document: unknown, status = 200): Response {
  return new Response(JSON.stringify(document), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Instagram Graph pre-send history", () => {
  test("requests the IGSID Instagram thread and merges sanitized messages by provider ID", async () => {
    let requestedUrl: URL | undefined;
    let requestedHeaders: Headers | undefined;
    const local = localHistoryReader([
      {
        id: "local-client",
        providerMessageId: "ig-client",
        text: "local version",
        occurredAt: anchorTime,
        direction: "inbound",
        hasAttachments: false,
        raw: { access_token: "must not escape" },
      },
    ]);
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requestedUrl = new URL(String(input));
      requestedHeaders = new Headers(init?.headers);
      return graphResponse(
        graphDocument([
          {
            id: "ig-client",
            from: { id: contactId },
            created_time: "2026-11-03T09:34:38+0000",
            message: "Graph duplicate",
          },
          {
            id: "ig-new-client",
            from: { id: contactId },
            created_time: "2026-11-03T09:34:40+0000",
            message: "Altă întrebare",
            attachments: { data: [] },
          },
          {
            id: "ig-operator",
            from: { id: config.businessId },
            created_time: "2026-11-03T09:34:43+0000",
            message: "Răspuns manual",
            attachments: { data: [{}] },
            raw: { pageAccessToken: "must not escape" },
          },
        ]),
      );
    }) as typeof fetch;
    const reader = createInstagramGraphConversationReader(config, local, { fetchImpl });

    const snapshot = await reader.getConversationHistory(contactId);

    expect(requestedUrl?.pathname).toBe("/v21.0/page-1/conversations");
    expect(requestedUrl?.searchParams.get("platform")).toBe("instagram");
    expect(requestedUrl?.searchParams.get("user_id")).toBe(contactId);
    expect(requestedUrl?.searchParams.get("fields")).toContain(
      "messages.limit(25){id,from,created_time,message,attachments}",
    );
    expect(requestedHeaders?.get("Authorization")).toBe("Bearer page-token");
    expect(snapshot?.complete).toBe(true);
    expect(
      snapshot?.messages.map((message) => [
        message.providerMessageId,
        message.direction,
        message.text,
        message.hasAttachments,
      ]),
    ).toEqual([
      ["ig-operator", "outbound", "Răspuns manual", true],
      ["ig-new-client", "inbound", "Altă întrebare", false],
      ["ig-client", "inbound", "local version", false],
    ]);
    expect(snapshot?.messages.every((message) => !("raw" in message))).toBe(true);
    expect(snapshot?.messages.every((message) => !("access_token" in message))).toBe(true);
  });

  test.each([
    ["invalid timestamp", {
      id: "bad-time",
      from: { id: contactId },
      created_time: "2026-02-30T09:34:40+0000",
      message: "text",
    }],
    ["invalid message ID shape", {
      id: 12,
      from: { id: contactId },
      created_time: "2026-11-03T09:34:40+0000",
      message: "text",
    }],
    ["invalid sender shape", {
      id: "bad-sender",
      from: { id: "someone-else" },
      created_time: "2026-11-03T09:34:40+0000",
      message: "text",
    }],
    ["invalid message text shape", {
      id: "bad-text",
      from: { id: contactId },
      created_time: "2026-11-03T09:34:40+0000",
      message: { text: "text" },
    }],
    ["invalid attachments shape", {
      id: "bad-attachments",
      from: { id: contactId },
      created_time: "2026-11-03T09:34:40+0000",
      message: "text",
      attachments: { data: "not-an-array" },
    }],
    ["null attachment item", {
      id: "null-attachment",
      from: { id: contactId },
      created_time: "2026-11-03T09:34:40+0000",
      message: "text",
      attachments: { data: [null] },
    }],
    ["scalar attachment item", {
      id: "scalar-attachment",
      from: { id: contactId },
      created_time: "2026-11-03T09:34:40+0000",
      message: "text",
      attachments: { data: ["image"] },
    }],
  ])("fails closed for a Graph message with %s", async (_caseName, invalidMessage) => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      {
        fetchImpl: (async () => graphResponse(graphDocument([invalidMessage]))) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test.each([
    ["an HTTP error", async () => graphResponse({ error: { code: 100 } }, 400)],
    ["malformed JSON", async () => new Response("{", { status: 200 })],
    ["no conversation", async () => graphResponse({ data: [] })],
    ["a conversation without messages", async () => graphResponse({ data: [{ id: "conversation-1" }] })],
  ])("fails closed for %s", async (_caseName, response) => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      { fetchImpl: (async () => response()) as typeof fetch },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test("fails closed when Graph returns more than one conversation", async () => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      {
        fetchImpl: (async () => graphResponse({
          data: [
            {
              id: "conversation-1",
              messages: {
                data: [{
                  id: "client-message-1",
                  from: { id: contactId },
                  created_time: "2026-11-03T09:34:40+0000",
                  message: "Primul fir",
                }],
              },
            },
            {
              id: "conversation-2",
              messages: {
                data: [{
                  id: "client-message-2",
                  from: { id: contactId },
                  created_time: "2026-11-03T09:34:41+0000",
                  message: "Al doilea fir",
                }],
              },
            },
          ],
        })) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test.each([
    ["an empty conversation", []],
    ["a conversation with no IGSID sender", [{
      id: "business-only",
      from: { id: config.businessId },
      created_time: "2026-11-03T09:34:40+0000",
      message: "Răspuns fără mesajul clientului în istoric",
    }]],
  ])("fails closed for %s", async (_caseName, messages) => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      {
        fetchImpl: (async () => graphResponse(graphDocument(messages))) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test("fails closed when local and Graph directions disagree for the same provider ID", async () => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader([{
        id: "local-client",
        providerMessageId: "same-provider-id",
        text: "Mesaj client",
        occurredAt: anchorTime,
        direction: "inbound",
        hasAttachments: false,
      }]),
      {
        fetchImpl: (async () => graphResponse(graphDocument([
          {
            id: "same-provider-id",
            from: { id: config.businessId },
            created_time: "2026-11-03T09:34:40+0000",
            message: "Răspuns business",
          },
          {
            id: "contact-evidence",
            from: { id: contactId },
            created_time: "2026-11-03T09:34:39+0000",
            message: "Mesaj client din Graph",
          },
        ]))) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test("fails closed when duplicate Graph IDs claim contradictory directions", async () => {
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      {
        fetchImpl: (async () => graphResponse(graphDocument([
          {
            id: "duplicate-graph-id",
            from: { id: contactId },
            created_time: "2026-11-03T09:34:40+0000",
            message: "Mesaj client",
          },
          {
            id: "duplicate-graph-id",
            from: { id: config.businessId },
            created_time: "2026-11-03T09:34:41+0000",
            message: "Răspuns business",
          },
        ]))) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test("fails closed when Graph fetch times out", async () => {
    const fetchImpl = ((_: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal == null) {
          reject(new Error("request signal missing"));
          return;
        }
        if (signal.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      })) as typeof fetch;
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader(),
      { fetchImpl, timeoutMs: 1 },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });

  test("fails closed without complete local history and does not read Graph", async () => {
    let fetched = false;
    const reader = createInstagramGraphConversationReader(
      config,
      localHistoryReader([], false),
      {
        fetchImpl: (async () => {
          fetched = true;
          return graphResponse(graphDocument([]));
        }) as typeof fetch,
      },
    );

    await expect(reader.getConversationHistory(contactId)).resolves.toBeUndefined();
    expect(fetched).toBe(false);

    const absentReader = createInstagramGraphConversationReader(
      config,
      { async getConversationHistory() { return undefined; } },
      { fetchImpl: (async () => graphResponse(graphDocument([]))) as typeof fetch },
    );
    await expect(absentReader.getConversationHistory(contactId)).resolves.toBeUndefined();
  });
});
