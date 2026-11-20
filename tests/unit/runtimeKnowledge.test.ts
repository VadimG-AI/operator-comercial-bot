import { describe, expect, test } from "vitest";

describe("approved runtime knowledge", () => {
  async function moduleUnderTest() {
    const module = await import("../../src/ai/runtimeKnowledge.js").catch(
      () => undefined,
    );
    expect(module).toBeDefined();
    if (module === undefined) throw new Error("runtimeKnowledge module missing");
    return module;
  }

  function fixtureDocuments() {
    return {
      products: {
        source: { workbookPath: "approved.xlsx", sha256: "approved" },
        products: [
          {
            sku: "SKU-1",
            name: "Crema Avocado",
            description: "Descriere aprobată SKU-1",
            basePrice: 100,
            status: "active",
            sourceId: "product:SKU-1",
          },
          {
            sku: "SKU-2",
            name: "Fond de ten BB",
            description: "Descriere aprobată SKU-2",
            basePrice: 200,
            status: "active",
            sourceId: "product:SKU-2",
          },
          {
            sku: "SKU-3",
            name: "Fond de ten BB",
            description: "Descriere aprobată SKU-3",
            basePrice: 200,
            status: "active",
            sourceId: "product:SKU-3",
          },
          {
            sku: "LIP-1",
            name: "Ruj test",
            description: "Descriere aprobată LIP-1",
            basePrice: 50,
            status: "active",
            sourceId: "product:LIP-1",
          },
        ],
      },
      offers: {
        source: { workbookPath: "approved.xlsx", sha256: "approved" },
        offers: {
          productOffers: [
            {
              sku: "SKU-1",
              quantity: 1,
              price: 100,
              deliveryIncluded: false,
              status: "active",
              sourceId: "offer:SKU-1-active",
            },
            {
              sku: "SKU-1",
              quantity: 2,
              price: 180,
              deliveryIncluded: true,
              status: "active",
              sourceId: "offer:SKU-1-quantity-2",
            },
            {
              sku: "SKU-1",
              quantity: 3,
              price: 250,
              deliveryIncluded: true,
              status: "inactive",
              sourceId: "offer:SKU-1-inactive",
            },
            {
              sku: "SKU-2",
              quantity: 1,
              price: 200,
              deliveryIncluded: false,
              status: "active",
              sourceId: "offer:SKU-2",
            },
          ],
          upsellRules: [],
        },
      },
      policies: {
        source: { workbookPath: "approved.xlsx", sha256: "approved" },
        policies: {
          usageBySku: [
            {
              sku: "SKU-1",
              denumire_canonica: "Crema Avocado",
              instructiune_verificata: "Folosiți conform descrierii aprobate.",
              status: "OK",
              sursa: "policy:SKU-1",
              regula_ai: "Nu adăugați instrucțiuni noi.",
            },
            {
              sku: "SKU-2",
              denumire_canonica: "Fond de ten BB",
              instructiune_verificata: "Folosiți conform descrierii aprobate.",
              status: "OK",
              sursa: "policy:SKU-2",
              regula_ai: "Nu adăugați instrucțiuni noi.",
            },
          ],
          faq: [],
          claimControls: [],
          approvedResponses: [],
          handoffRules: [],
        },
      },
      adRoutes: {
        routes: [
          {
            adId: "120254240346460359",
            productName: "Crema Avocado",
            allowedSkus: ["SD40985"],
            shades: {},
            customerTerms: ["avocado", "crema avocado"],
            offers: [
              { quantity: 3, price: 538, deliveryIncluded: true },
            ],
            sourceId: "ad-route:120254240346460359",
          },
          {
            adId: "120251174760510361",
            productName: "Stick Kakashow",
            allowedSkus: ["C435-1", "C435-2"],
            shades: { Ivory: "C435-1", Natural: "C435-2" },
            customerTerms: [
              "stick",
              "kakashow",
              "fond de ten",
              "crema tonala",
              "ivory",
              "natural",
            ],
            offers: [
              { quantity: 1, price: 269, deliveryIncluded: false },
              { quantity: 2, price: 420, deliveryIncluded: true },
            ],
            sourceId: "ad-route:120251174760510361",
          },
        ],
      },
    };
  }

  function runtimeKnowledge(module: Awaited<ReturnType<typeof moduleUnderTest>>) {
    const fixtures = fixtureDocuments();
    return module.parseRuntimeKnowledge(
      fixtures.products,
      fixtures.offers,
      fixtures.policies,
      fixtures.adRoutes,
    );
  }

  test("resolves an explicit SKU to only its approved offer and rules", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Vreau SKU-1, vă rog." }],
      runtimeKnowledge(module),
    );

    expect(context.knownOrder).toEqual({
      productName: "Crema Avocado",
      productSku: "SKU-1",
    });
    expect(context.allowedSkus).toEqual(["SKU-1"]);
    expect(context.catalogOffers.map((offer) => offer.sourceId)).toEqual([
      "offer:SKU-1-active",
    ]);
    expect(context.rules.map((rule) => rule.sourceId)).toEqual(["policy:SKU-1"]);
  });

  test("resolves one exact normalized canonical product name", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Mă interesează crema avocado." }],
      runtimeKnowledge(module),
    );

    expect(context.allowedSkus).toEqual(["SKU-1"]);
    expect(context.knownOrder.quantity).toBeUndefined();
    expect(context.catalogOffers.map((offer) => offer.quantity)).toEqual([1]);
  });

  test.each(["2 bucăți", "2 buc", "2 шт", "2 штуки", "2"])(
    "extracts quantity two from the explicit phrase %s and filters offers",
    async (quantityText) => {
      const module = await moduleUnderTest();
      const context = module.resolveRuntimeContext(
        [{ role: "customer", text: `Mă interesează Crema Avocado, ${quantityText}.` }],
        runtimeKnowledge(module),
      );

      expect(context.knownOrder.quantity).toBe(2);
      expect(context.catalogOffers.map((offer) => offer.sourceId)).toEqual([
        "offer:SKU-1-quantity-2",
      ]);
      expect(context.catalogOffers.map((offer) => offer.quantity)).toEqual([2]);
    },
  );

  test("refuses a canonical name shared by multiple variant SKUs", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Mă interesează Fond de ten BB." }],
      runtimeKnowledge(module),
    );

    expect(context.knownOrder).toEqual({});
    expect(context.allowedSkus).toEqual([]);
    expect(context.catalogOffers).toEqual([]);
    expect(context.rules).toEqual([]);
  });

  test("uses the exact approved Avocado ad route before generic catalog offers", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Cât costă?" }],
      runtimeKnowledge(module),
      { adId: "120254240346460359" },
    );

    expect(context.knownOrder).toEqual({
      productName: "Crema Avocado",
      productSku: "SD40985",
      quantity: 3,
    });
    expect(context.allowedSkus).toEqual(["SD40985"]);
    expect(context.catalogOffers).toEqual([
      expect.objectContaining({
        sku: "SD40985",
        quantity: 3,
        price: 538,
        deliveryIncluded: true,
        sourceId: "ad-route:120254240346460359",
      }),
    ]);
  });

  test("keeps both Stick SKUs allowed and does not choose a final SKU without a shade", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Cât costă?" }],
      runtimeKnowledge(module),
      { adId: "120251174760510361" },
    );

    expect(context.knownOrder).toEqual({
      productName: "Stick Kakashow",
    });
    expect(context.allowedSkus).toEqual(["C435-1", "C435-2"]);
    expect(context.catalogOffers).toEqual([
      expect.objectContaining({
        sku: "C435-1",
        quantity: 1,
        price: 269,
        deliveryIncluded: false,
      }),
      expect.objectContaining({
        sku: "C435-2",
        quantity: 1,
        price: 269,
        deliveryIncluded: false,
      }),
    ]);
  });

  test("selects the Stick SKU and matching offer only after the shade is explicit", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Vreau nuanța Natural, 2 bucăți." }],
      runtimeKnowledge(module),
      { adId: "120251174760510361" },
    );

    expect(context.knownOrder).toEqual({
      productName: "Stick Kakashow",
      productSku: "C435-2",
      quantity: 2,
    });
    expect(context.allowedSkus).toEqual(["C435-2"]);
    expect(context.catalogOffers).toEqual([
      expect.objectContaining({
        sku: "C435-2",
        quantity: 2,
        price: 420,
        deliveryIncluded: true,
        sourceId: "ad-route:120251174760510361",
      }),
    ]);
    expect(context.variantLabels).toEqual({ "C435-2": "Natural" });
  });

  test("uses the route bundle when the customer starts with an allowed quantity and quotes an old price", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "2 dacă-s la 470 lei" }],
      runtimeKnowledge(module),
      { adId: "120251174760510361" },
    );

    expect(context.knownOrder.quantity).toBe(2);
    expect(context.catalogOffers).toEqual([
      expect.objectContaining({ quantity: 2, price: 420, deliveryIncluded: true }),
      expect.objectContaining({ quantity: 2, price: 420, deliveryIncluded: true }),
    ]);
  });

  test.each([
    "Mă interesează rujurile.",
    "Vreau spraiul pentru creșterea părului.",
  ])("fails closed when a mapped referral conflicts with explicit product intent: %s", async (text) => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text }],
      runtimeKnowledge(module),
      { adId: "120251174760510361" },
    );

    expect(context.contradictorySource).toBe(true);
    expect(context.knownOrder).toEqual({});
    expect(context.catalogOffers).toEqual([]);
    expect(context.allowedSkus).toEqual([]);
  });

  test("does not substitute generic catalog pricing for an unknown ad ID", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Mă interesează crema avocado." }],
      runtimeKnowledge(module),
      { adId: "999999999999999999" },
    );

    expect(context.knownOrder).toEqual({});
    expect(context.catalogOffers).toEqual([]);
    expect(context.allowedSkus).toEqual([]);
  });

  test("loads the approved catalog fixtures from the supplied base directory", async () => {
    const module = await moduleUnderTest();
    const knowledge = module.loadRuntimeKnowledge(process.cwd());

    expect(knowledge.products.some((product) => product.sku === "SD40985")).toBe(
      true,
    );
    expect(knowledge.offers.length).toBeGreaterThan(0);
    expect(knowledge.claimControls?.length ?? 0).toBeGreaterThan(0);
    expect(knowledge.approvedResponses?.length ?? 0).toBeGreaterThan(0);
  });

  test("exposes only the verified usage policy and its source for SD40985 and SD80939", async () => {
    const module = await moduleUnderTest();
    const knowledge = module.loadRuntimeKnowledge(process.cwd());
    const approved = module.resolveRuntimeContext(
      [{ role: "customer", text: "Cum folosesc Crema Avocado?" }],
      knowledge,
    );
    const missing = module.resolveRuntimeContext(
      [{ role: "customer", text: "Cum folosesc Crema dragon?" }],
      knowledge,
    );

    expect(approved.usagePolicy).toEqual(expect.objectContaining({
      sku: "SD40985",
      status: "OK",
      instruction: "Aplică o cantitate moderată pe față și gât, dimineața și/sau seara, pe pielea curățată, și masează ușor până la absorbție completă. Pentru rezultate optime, folosește zilnic.",
      sourceId: "Price!B4:D4",
    }));
    expect(missing.usagePolicy).toEqual(expect.objectContaining({
      sku: "SD80939",
      status: "LIPSĂ INSTRUCȚIUNE",
      sourceId: "Price!B6,D6 + skin-look.com (descriere oficială)",
    }));
    expect(approved.productDescription).toBeUndefined();
    expect(missing.productDescription).toBeUndefined();
  });

  test("flags an ambiguous second product in an explicit multi-product request", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "2 cu Retinol, 1 cu Colagen" }],
      module.loadRuntimeKnowledge(process.cwd()),
    );

    expect(context.handoffReason).toBe("ambiguous_multi_product");
    expect(context.ambiguousProductTerms).toContain("Colagen");
  });

  test("does not flag ordinary product questions as ambiguous multi-product orders", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [{ role: "customer", text: "Am o întrebare despre crema cu colagen și retinol." }],
      module.loadRuntimeKnowledge(process.cwd()),
    );

    expect(context.handoffReason).toBeUndefined();
  });

  test("does not treat repeat-purchase history and delivery wording as multiple products", async () => {
    const module = await moduleUnderTest();
    const context = module.resolveRuntimeContext(
      [
        { role: "customer", text: "Eu am mai luat de 2 ori cremă de la dumneavoastră. Vreau să mai comand." },
        { role: "customer", text: "Dragon blood 2 bucăți + livrare" },
        { role: "customer", text: "Da, 2 bucăți, cu livrare" },
      ],
      module.loadRuntimeKnowledge(process.cwd()),
    );

    expect(context.handoffReason).toBeUndefined();
  });

  test("rejects malformed fixture documents instead of returning partial knowledge", async () => {
    const module = await moduleUnderTest();
    const fixtures = fixtureDocuments();
    const malformedProducts = {
      ...fixtures.products,
      products: [{ ...fixtures.products.products[0], sku: 17 }],
    };

    expect(() =>
      module.parseRuntimeKnowledge(
        malformedProducts,
        fixtures.offers,
        fixtures.policies,
        fixtures.adRoutes,
      ),
    ).toThrow();
  });

  test("rejects malformed approved ad routes instead of loading partial knowledge", async () => {
    const module = await moduleUnderTest();
    const fixtures = fixtureDocuments();
    const malformedAdRoutes = {
      ...fixtures.adRoutes,
      routes: [{ ...fixtures.adRoutes.routes[0], adId: 120254240346460359 }],
    };

    expect(() =>
      module.parseRuntimeKnowledge(
        fixtures.products,
        fixtures.offers,
        fixtures.policies,
        malformedAdRoutes,
      ),
    ).toThrow();
  });
});
