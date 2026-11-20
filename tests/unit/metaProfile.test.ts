import { describe, expect, test, vi } from "vitest";

import { fetchMetaProfileName } from "../../src/channels/meta/profile.js";

const config = {
  pageId: "page-1",
  pageAccessToken: "secret-token",
  graphVersion: "v26.0",
};

describe("Meta profile name", () => {
  test("reads_the_Facebook_display_name_without_exposing_the_token_in_the_URL", async () => {
    const fetchImpl = vi.fn(async (_url: URL | RequestInfo, init?: RequestInit) =>
      new Response(JSON.stringify({ name: "Vera Cernegal" }), { status: 200 }),
    ) as unknown as typeof fetch;

    await expect(fetchMetaProfileName(config, "psid-1", "messenger", { fetchImpl }))
      .resolves.toBe("Vera Cernegal");
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(String(url)).not.toContain("secret-token");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer secret-token" });
  });

  test("uses_the_Instagram_username_when_the_display_name_is_absent", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ username: "vera_skin" }), { status: 200 }),
    ) as unknown as typeof fetch;

    await expect(fetchMetaProfileName(config, "igsid-1", "instagram", { fetchImpl }))
      .resolves.toBe("vera_skin");
  });

  test("falls_back_to_the_named_conversation_participant_for_a_page_token", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 100 } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        data: [{ participants: { data: [
          { id: "page-1", name: "Skin Look" },
          { id: "psid-1", name: "Vera Cernegal" },
        ] } }],
      }), { status: 200 })) as unknown as typeof fetch;

    await expect(fetchMetaProfileName(config, "psid-1", "messenger", { fetchImpl }))
      .resolves.toBe("Vera Cernegal");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[1]![0]))
      .toContain("conversations");
  });
});
