import { describe, expect, test } from "vitest";

import { fetchProductPageContext } from "../../src/ai/productPage.js";

describe("product landing reader", () => {
  test("reads the product and offer from an approved Skin Look landing", async () => {
    const context = await fetchProductPageContext(
      "https://skinlook-cushion-vipabc.vercel.app/",
      {
        fetchImpl: async () => new Response(`<!doctype html><html><head>
          <title>Fond de ten Air Cushion VIPABC</title>
          <meta name="description" content="Acoperire completă, aspect natural">
        </head><body><script>ignore 999 lei</script>
          <h1>Fond de ten Air Cushion VIPABC</h1>
          <p>1 buc 175 lei + livrare 40 lei = 215 lei</p>
          <p>2 buc 270 lei cu livrare gratuită. Nuanțe #01 și #02.</p>
        </body></html>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      },
    );

    expect(context).toMatchObject({
      url: "https://skinlook-cushion-vipabc.vercel.app/",
      title: "Fond de ten Air Cushion VIPABC",
      prices: [40, 175, 215, 270],
    });
    expect(context.text).toContain("Nuanțe #01 și #02");
    expect(context.text).not.toContain("999 lei");
  });

  test("rejects links outside the Skin Look landing hosts", async () => {
    await expect(fetchProductPageContext("https://example.com/product")).rejects.toThrow(
      "product_page_host_not_allowed",
    );
  });
});
