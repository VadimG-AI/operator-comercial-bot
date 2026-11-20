import { describe, expect, test } from "vitest";

describe("SendPulse Messenger history referral lookup", () => {
  async function moduleUnderTest() {
    const module = await import(
      "../../src/channels/sendpulse/historyClient.js"
    ).catch(() => undefined);
    expect(module).toBeDefined();
    if (module === undefined) throw new Error("SendPulse history client missing");
    return module;
  }

  test("reads history with bearer auth and returns the first valid referral ad ID", async () => {
    const module = await moduleUnderTest();
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      requestedUrl = String(input);
      requestedInit = init;
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            { data: { ads_context_data: { ad_title: "title only" } } },
            {
              data: {
                referral: { ad_id: "120254240346460359" },
                ads_context_data: { ad_title: "Avocado" },
              },
            },
            { data: { referral: { ad_id: "120251174760510361" } } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const client = new module.SendPulseHistoryClient("  static-bearer-token\n", {
      fetchImpl,
    });

    await expect(client.getReferral("contact-42")).resolves.toBe(
      "120254240346460359",
    );
    expect(requestedUrl).toBe(
      "https://api.sendpulse.com/messenger/chats/messages?contact_id=contact-42&size=100&order=desc",
    );
    expect(requestedInit?.method).toBe("GET");
    expect(new Headers(requestedInit?.headers).get("authorization")).toBe(
      "Bearer static-bearer-token",
    );
  });

  test("returns no referral when the history request fails", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    });

    await expect(client.getReferral("contact-42")).resolves.toBeUndefined();
  });

  test("returns no referral for malformed history or a title without referral data", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [
              { data: { ads_context_data: { ad_title: "not an ad ID" } } },
              { data: { referral: { ad_id: 120254240346460359 } } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.getReferral("contact-42")).resolves.toBeUndefined();
  });

  test("keeps accepting the existing referral response when success is omitted", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            data: [{ data: { referral: { ad_id: "120254240346460359" } } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.getReferral("contact-42")).resolves.toBe(
      "120254240346460359",
    );
  });

  test("reads and strictly maps inbound and outbound conversation messages", async () => {
    const module = await moduleUnderTest();
    let requestedUrl = "";
    let requestedInit: RequestInit | undefined;
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async (input, init) => {
        requestedUrl = String(input);
        requestedInit = init;
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "message-in",
                created_at: "2026-10-28T10:00:00.000Z",
                direction: 1,
                data: {
                  mid: "provider-in",
                  text: "Question",
                  attachments: [],
                },
              },
              {
                id: "message-out",
                created_at: "2026-10-28T09:59:00.000Z",
                direction: 2,
                data: { text: "Answer" },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await expect(client.getConversationHistory("contact-42")).resolves.toEqual({
      complete: true,
      messages: [
        {
          id: "message-in",
          providerMessageId: "provider-in",
          text: "Question",
          occurredAt: new Date("2026-10-28T10:00:00.000Z"),
          direction: "inbound",
          hasAttachments: false,
        },
        {
          id: "message-out",
          text: "Answer",
          occurredAt: new Date("2026-10-28T09:59:00.000Z"),
          direction: "outbound",
          hasAttachments: false,
        },
      ],
    });
    expect(requestedUrl).toBe(
      "https://api.sendpulse.com/messenger/chats/messages?contact_id=contact-42&size=100&order=desc",
    );
    expect(requestedInit?.method).toBe("GET");
    expect(new Headers(requestedInit?.headers).get("authorization")).toBe(
      "Bearer static-bearer-token",
    );
  });

  test("uses data.message_id as the provider message ID when data.mid is absent", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "sendpulse-message-id",
                created_at: "2026-10-28T10:00:00.000Z",
                direction: 2,
                data: { message_id: "meta-message-id", text: null },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.getConversationHistory("contact-42")).resolves.toEqual({
      complete: true,
      messages: [
        {
          id: "sendpulse-message-id",
          providerMessageId: "meta-message-id",
          occurredAt: new Date("2026-10-28T10:00:00.000Z"),
          direction: "outbound",
          hasAttachments: false,
        },
      ],
    });
  });

  test("maps nonempty attachments to an attachment flag without fetching them", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "message-in",
                created_at: "2026-10-28T10:00:00.000Z",
                direction: 1,
                data: { text: "Photo", attachments: [{ type: "image" }] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.getConversationHistory("contact-42")).resolves.toEqual({
      complete: true,
      messages: [
        {
          id: "message-in",
          text: "Photo",
          occurredAt: new Date("2026-10-28T10:00:00.000Z"),
          direction: "inbound",
          hasAttachments: true,
        },
      ],
    });
  });

  test("treats null text as absent for a message with an image attachment", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "image-message",
                created_at: "2026-10-28T10:00:00.000Z",
                direction: 1,
                data: { text: null, attachments: [{ type: "image" }] },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(client.getConversationHistory("contact-42")).resolves.toEqual({
      complete: true,
      messages: [
        {
          id: "image-message",
          occurredAt: new Date("2026-10-28T10:00:00.000Z"),
          direction: "inbound",
          hasAttachments: true,
        },
      ],
    });
  });

  test.each([
    ["success is not true", { success: false, data: [] }],
    ["data is not an array", { success: true, data: {} }],
    ["message id is empty", {
      success: true,
      data: [{ id: "  ", created_at: "2026-10-28T10:00:00.000Z", direction: 1 }],
    }],
    ["created_at is not a valid ISO date", {
      success: true,
      data: [{ id: "m", created_at: "not-a-date", direction: 1 }],
    }],
    ["direction is unsupported", {
      success: true,
      data: [{ id: "m", created_at: "2026-10-28T10:00:00.000Z", direction: 3 }],
    }],
    ["text has the wrong type", {
      success: true,
      data: [{ id: "m", created_at: "2026-10-28T10:00:00.000Z", direction: 1, data: { text: 42 } }],
    }],
    ["attachments have the wrong type", {
      success: true,
      data: [{ id: "m", created_at: "2026-10-28T10:00:00.000Z", direction: 1, data: { attachments: {} } }],
    }],
  ])("fails closed when %s", async (_label, document) => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(JSON.stringify(document), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    await expect(
      client.getConversationHistory("contact-42"),
    ).resolves.toBeUndefined();
  });

  test("treats missing or null attachments as an empty list", async () => {
    const module = await moduleUnderTest();
    const client = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: [
              { id: "missing", created_at: "2026-10-28T10:00:00.000Z", direction: 1 },
              { id: "null", created_at: "2026-10-28T09:59:00.000Z", direction: 2, data: { attachments: null } },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const snapshot = await client.getConversationHistory("contact-42");
    expect(snapshot?.messages.map((message: { hasAttachments: boolean }) => message.hasAttachments)).toEqual([
      false,
      false,
    ]);
  });

  test("fails closed on HTTP, JSON, thrown fetch, and timeout failures", async () => {
    const module = await moduleUnderTest();
    const unavailable = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () => new Response("unavailable", { status: 503 }),
    });
    const malformedJson = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () => new Response("{", { status: 200 }),
    });
    const thrown = new module.SendPulseHistoryClient("static-bearer-token", {
      fetchImpl: async () => {
        throw new Error("private message data must not be logged");
      },
    });
    const timedOut = new module.SendPulseHistoryClient("static-bearer-token", {
      timeoutMs: 1,
      fetchImpl: async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    });

    await expect(unavailable.getConversationHistory("contact-42")).resolves.toBeUndefined();
    await expect(malformedJson.getConversationHistory("contact-42")).resolves.toBeUndefined();
    await expect(thrown.getConversationHistory("contact-42")).resolves.toBeUndefined();
    await expect(timedOut.getConversationHistory("contact-42")).resolves.toBeUndefined();
  });

  test("marks full batches and explicit pagination metadata incomplete", async () => {
    const module = await moduleUnderTest();
    const validMessage = (id: string) => ({
      id,
      created_at: "2026-10-28T10:00:00.000Z",
      direction: 1,
    });
    const clientFor = (document: unknown) =>
      new module.SendPulseHistoryClient("static-bearer-token", {
        fetchImpl: async () =>
          new Response(JSON.stringify(document), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });

    await expect(
      clientFor({ success: true, data: Array.from({ length: 100 }, (_, index) => validMessage(`m-${index}`)) })
        .getConversationHistory("contact-42"),
    ).resolves.toMatchObject({ complete: false });
    await expect(
      clientFor({ success: true, data: [validMessage("m-1")], meta: { next_page: 2 } })
        .getConversationHistory("contact-42"),
    ).resolves.toMatchObject({ complete: false });
    await expect(
      clientFor({ success: true, data: [validMessage("m-1")], meta: { total: 2 } })
        .getConversationHistory("contact-42"),
    ).resolves.toMatchObject({ complete: false });
    await expect(
      clientFor({ success: true, data: [validMessage("m-1")], meta: { opaque: "metadata" } })
        .getConversationHistory("contact-42"),
    ).resolves.toMatchObject({ complete: true });
  });
});
