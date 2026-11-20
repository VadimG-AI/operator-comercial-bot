import { describe, expect, test, vi } from "vitest";

import { fetchMetaPostContext } from "../../src/channels/meta/postContext.js";

const config = {
  pageId: "111",
  pageAccessToken: "page-token",
  graphVersion: "v26.0",
};

describe("Meta post context", () => {
  test("extracts the product title and Skin Look landing from the post card", async () => {
    const landing = "https://skinlook-cushion-vipabc.vercel.app/";
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      message: "Fond de ten Air Cushion VIPABC — acoperire naturală",
      attachments: {
        data: [{
          title: "Fond de ten Air Cushion VIPABC",
          target: { url: `https://l.facebook.com/l.php?u=${encodeURIComponent(landing)}&h=demo` },
        }],
      },
    }), { headers: { "content-type": "application/json" } }));

    await expect(fetchMetaPostContext(config, "post-9", { fetchImpl })).resolves.toEqual({
      title: "Fond de ten Air Cushion VIPABC",
      landingUrl: landing,
      sourceId: "meta-post:post-9",
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toContain("/v26.0/post-9");
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer page-token");
  });

  test("prefixes numeric referral post IDs with the page ID for Graph", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      message: "Cremă cu ulei de cal pentru călcâie",
    }), { headers: { "content-type": "application/json" } }));

    await expect(fetchMetaPostContext(config, "122186518658944028", { fetchImpl }))
      .resolves.toMatchObject({
        title: "Cremă cu ulei de cal pentru călcâie",
        sourceId: "meta-post:122186518658944028",
      });
    expect(String(fetchImpl.mock.calls[0]![0]))
      .toContain("/v26.0/111_122186518658944028");
  });

  test("fails closed without exposing Graph response details", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { message: "token and private details" } }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));

    await expect(fetchMetaPostContext(config, "post-9", { fetchImpl }))
      .rejects.toThrow("Meta post context failed with HTTP 403");
    await expect(fetchMetaPostContext(config, "post-9", { fetchImpl }))
      .rejects.not.toThrow(/token|private details/iu);
  });
});
