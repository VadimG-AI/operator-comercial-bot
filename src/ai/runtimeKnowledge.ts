import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type RuntimeProduct = {
  sku: string;
  name: string;
  description?: string;
  status: string;
  sourceId: string;
};

export type RuntimeOffer = {
  sku: string;
  quantity: number;
  price: number;
  deliveryIncluded: boolean;
  status: string;
  sourceId: string;
};

export type RuntimeRule = {
  skus: string[];
  text: string;
  sourceId: string;
};

export type RuntimeUsagePolicy = {
  sku: string;
  canonicalName: string;
  status: string;
  instruction: string | null;
  sourceId: string;
  aiRule?: string;
};

export type RuntimeClaimControl = {
  category: string;
  permitted: string;
  prohibited: string;
  action: string;
  sourceId: string;
};

export type RuntimeApprovedResponse = {
  sku: string;
  condition?: string;
  romanian?: string;
  russian?: string;
  systemRule: string;
  sourceId: string;
};

export type RuntimeAdOffer = {
  quantity: number;
  price: number;
  deliveryIncluded: boolean;
};

export type RuntimeAdBundleLine = {
  sku: string;
  quantity: number;
  price: number;
};

// Set aprobat de proprietar pe reclamă: un total pentru client, rânduri separate în CRM.
export type RuntimeAdBundle = {
  total: number;
  lines: RuntimeAdBundleLine[];
};

export type RuntimeAdRoute = {
  adId: string;
  productName: string;
  allowedSkus: string[];
  shades: Record<string, string>;
  customerTerms: string[];
  offers: RuntimeAdOffer[];
  // Prețuri aprobate de proprietar pentru produse însoțitoare sau seturi din răspunsul fix al reclamei.
  extraPrices?: number[];
  bundles?: RuntimeAdBundle[];
  sourceId: string;
};

export type RuntimeKnowledge = {
  products: RuntimeProduct[];
  offers: RuntimeOffer[];
  rules: RuntimeRule[];
  usageBySku?: RuntimeUsagePolicy[];
  claimControls?: RuntimeClaimControl[];
  approvedResponses?: RuntimeApprovedResponse[];
  adRoutes: RuntimeAdRoute[];
  // Playbookul vânzătorului (fixtures/catalog/seller-playbook.md), aprobat de proprietar.
  playbook?: string;
};

export const PLAYBOOK_SOURCE_ID = "seller-playbook-v2";

export const RUNTIME_KNOWLEDGE_FILE_MANIFEST = [
  { key: "playbook", logicalLabel: "seller-playbook", fileName: "seller-playbook.md" },
  { key: "products", logicalLabel: "products", fileName: "products.json" },
  { key: "offers", logicalLabel: "offers", fileName: "offers.json" },
  { key: "policies", logicalLabel: "policies", fileName: "policies.json" },
  { key: "adRoutes", logicalLabel: "ad-routes", fileName: "ad-routes.json" },
] as const;

export type RuntimeKnowledgeFileKey =
  (typeof RUNTIME_KNOWLEDGE_FILE_MANIFEST)[number]["key"];

function runtimeKnowledgeFileName(key: RuntimeKnowledgeFileKey): string {
  const entry = RUNTIME_KNOWLEDGE_FILE_MANIFEST.find((candidate) => candidate.key === key);
  if (entry === undefined) throw new Error(`Unknown runtime knowledge file key: ${key}`);
  return entry.fileName;
}

export function runtimeKnowledgeFilePath(
  baseDir: string,
  key: RuntimeKnowledgeFileKey,
): string {
  return resolve(baseDir, "fixtures", "catalog", runtimeKnowledgeFileName(key));
}

export type RuntimeMessage = {
  role: "customer" | "assistant";
  text: string;
};

export type RuntimeContext = {
  knownOrder: Record<string, string | number>;
  catalogOffers: RuntimeOffer[];
  rules: RuntimeRule[];
  allowedSkus: string[];
  variantLabels: Record<string, string>;
  contradictorySource: boolean;
  // All active offers of the resolved product, so a price answer can list every bundle.
  priceList: RuntimeOffer[];
  productDescription?: string;
  usagePolicy?: RuntimeUsagePolicy;
  handoffReason?: string;
  handoffDetails?: string;
  ambiguousProductTerms?: string[];
};

type JsonRecord = Record<string, unknown>;

function record(value: unknown, label: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid approved catalog fixture: ${label} must be an object`);
  }
  return value as JsonRecord;
}

function array(
  value: unknown,
  label: string,
  requireItems = false,
): unknown[] {
  if (!Array.isArray(value) || (requireItems && value.length === 0)) {
    throw new Error(
      `Invalid approved catalog fixture: ${label} must be ${requireItems ? "a non-empty" : "an"} array`,
    );
  }
  return value;
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid approved catalog fixture: ${label} must be a non-empty string`);
  }
  return value.trim();
}

function stringField(item: JsonRecord, key: string, label: string): string {
  return nonEmptyString(item[key], `${label}.${key}`);
}

function numberField(item: JsonRecord, key: string, label: string): number {
  const value = item[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid approved catalog fixture: ${label}.${key} must be a finite number`);
  }
  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function policyMentionsSku(policySku: string, sku: string): boolean {
  const pattern = new RegExp(
    `(^|[^\\p{L}\\p{N}])${escapeRegExp(sku)}($|[^\\p{L}\\p{N}])`,
    "iu",
  );
  return pattern.test(policySku);
}

function parseProducts(document: unknown): RuntimeProduct[] {
  const root = record(document, "products.json");
  return array(root.products, "products.json.products", true).map((value, index) => {
    const item = record(value, `products.json.products[${index}]`);
    return {
      sku: stringField(item, "sku", `products.json.products[${index}]`),
      name: stringField(item, "name", `products.json.products[${index}]`),
      description: typeof item.description === "string" ? item.description : "",
      status: stringField(item, "status", `products.json.products[${index}]`),
      sourceId: stringField(item, "sourceId", `products.json.products[${index}]`),
    };
  });
}

function parseOffers(document: unknown): RuntimeOffer[] {
  const root = record(document, "offers.json");
  const offers = record(root.offers, "offers.json.offers");
  return array(
    offers.productOffers,
    "offers.json.offers.productOffers",
    true,
  ).map((value, index) => {
    const label = `offers.json.offers.productOffers[${index}]`;
    const item = record(value, label);
    const quantity = numberField(item, "quantity", label);
    const price = numberField(item, "price", label);
    if (!Number.isInteger(quantity) || quantity < 1 || price < 0) {
      throw new Error(`Invalid approved catalog fixture: ${label} has invalid quantity or price`);
    }
    if (typeof item.deliveryIncluded !== "boolean") {
      throw new Error(`Invalid approved catalog fixture: ${label}.deliveryIncluded must be a boolean`);
    }
    return {
      sku: stringField(item, "sku", label),
      quantity,
      price,
      deliveryIncluded: item.deliveryIncluded,
      status: stringField(item, "status", label),
      sourceId: stringField(item, "sourceId", label),
    };
  });
}

function parsePolicies(document: unknown): {
  rules: RuntimeRule[];
  usageBySku: RuntimeUsagePolicy[];
  claimControls: RuntimeClaimControl[];
  approvedResponses: RuntimeApprovedResponse[];
} {
  const root = record(document, "policies.json");
  const policies = record(root.policies, "policies.json.policies");
  const usageBySku = array(
    policies.usageBySku,
    "policies.json.policies.usageBySku",
    true,
  ).map((value, index) => {
    const label = `policies.json.policies.usageBySku[${index}]`;
    const item = record(value, label);
    const status = stringField(item, "status", label);
    const instruction = stringField(item, "instructiune_verificata", label);
    return {
      sku: stringField(item, "sku", label),
      canonicalName: stringField(item, "denumire_canonica", label),
      status,
      instruction: status === "OK" ? instruction : null,
      sourceId: stringField(item, "sursa", label),
      ...(typeof item.regula_ai === "string" ? { aiRule: item.regula_ai } : {}),
    };
  });

  const approvedResponses = array(
    policies.approvedResponses,
    "policies.json.policies.approvedResponses",
  ).map((value, index) => {
    const label = `policies.json.policies.approvedResponses[${index}]`;
    const item = record(value, label);
    const response: RuntimeApprovedResponse = {
      sku: stringField(item, "sku", label),
      systemRule: stringField(item, "regula_pentru_sistem", label),
      sourceId: stringField(item, "sursa", label),
    };
    if (typeof item.conditie === "string") response.condition = item.conditie;
    if (typeof item.romana === "string") response.romanian = item.romana;
    if (typeof item.russkii === "string") response.russian = item.russkii;
    return response;
  });
  const claimControls = array(
    policies.claimControls,
    "policies.json.policies.claimControls",
  ).map((value, index) => {
    const label = `policies.json.policies.claimControls[${index}]`;
    const item = record(value, label);
    return {
      category: stringField(item, "categorie", label),
      permitted: stringField(item, "permis", label),
      prohibited: stringField(item, "interzis", label),
      action: stringField(item, "actiune", label),
      sourceId: `policies.json#claimControls[${index}]`,
    };
  });
  const usageRules = usageBySku
    .filter((policy) => policy.status === "OK" && policy.instruction !== null)
    .map((policy) => ({
      skus: [policy.sku],
      sourceId: policy.sourceId,
      text: policy.instruction!,
    }));
  const responseRules = approvedResponses.map((response) => {
    const text = [
      response.condition === undefined ? "" : `Condiție: ${response.condition}`,
      response.romanian === undefined ? "" : `Răspuns aprobat: ${response.romanian}`,
      response.russian === undefined ? "" : `Răspuns aprobat (RU): ${response.russian}`,
      `Regulă: ${response.systemRule}`,
    ]
      .filter((part) => part.length > 0)
      .join("\n");
    return {
      skus: [response.sku],
      sourceId: response.sourceId,
      text,
    };
  });

  return {
    rules: [...usageRules, ...responseRules],
    usageBySku,
    claimControls,
    approvedResponses,
  };
}

function parseAdRoutes(document: unknown): RuntimeAdRoute[] {
  const root = record(document, "ad-routes.json");
  const routes = array(root.routes, "ad-routes.json.routes", true).map(
    (value, index) => {
      const label = `ad-routes.json.routes[${index}]`;
      const item = record(value, label);
      const adId = stringField(item, "adId", label);
      if (!/^[1-9]\d{0,19}$/.test(adId)) {
        throw new Error(`Invalid approved ad route: ${label}.adId must be numeric`);
      }

      const allowedSkus = array(
        item.allowedSkus,
        `${label}.allowedSkus`,
        true,
      ).map((sku, skuIndex) =>
        nonEmptyString(sku, `${label}.allowedSkus[${skuIndex}]`),
      );
      if (new Set(allowedSkus).size !== allowedSkus.length) {
        throw new Error(`Invalid approved ad route: ${label}.allowedSkus must be unique`);
      }

      const shadesRecord = record(item.shades, `${label}.shades`);
      const shades: Record<string, string> = {};
      for (const [shade, skuValue] of Object.entries(shadesRecord)) {
        const normalizedShade = nonEmptyString(shade, `${label}.shades key`);
        const sku = nonEmptyString(skuValue, `${label}.shades.${normalizedShade}`);
        if (!allowedSkus.includes(sku)) {
          throw new Error(`Invalid approved ad route: ${label} shade SKU is not allowed`);
        }
        shades[normalizedShade] = sku;
      }
      const customerTerms = array(
        item.customerTerms,
        `${label}.customerTerms`,
        true,
      ).map((term, termIndex) =>
        nonEmptyString(term, `${label}.customerTerms[${termIndex}]`),
      );

      // A route without its own offers is priced from the Price sheet, see withCatalogPrices.
      const offers = (item.offers === undefined
        ? []
        : array(item.offers, `${label}.offers`, true)
      ).map(
        (offerValue, offerIndex) => {
          const offerLabel = `${label}.offers[${offerIndex}]`;
          const offer = record(offerValue, offerLabel);
          const quantity = numberField(offer, "quantity", offerLabel);
          const price = numberField(offer, "price", offerLabel);
          if (!Number.isInteger(quantity) || quantity < 1 || price < 0) {
            throw new Error(`Invalid approved ad route: ${offerLabel} has invalid quantity or price`);
          }
          if (typeof offer.deliveryIncluded !== "boolean") {
            throw new Error(
              `Invalid approved ad route: ${offerLabel}.deliveryIncluded must be a boolean`,
            );
          }
          return {
            quantity,
            price,
            deliveryIncluded: offer.deliveryIncluded,
          };
        },
      );
      const quantities = offers.map((offer) => offer.quantity);
      if (new Set(quantities).size !== quantities.length) {
        throw new Error(`Invalid approved ad route: ${label} offer quantities must be unique`);
      }

      const extraPrices = (item.extraPrices === undefined
        ? []
        : array(item.extraPrices, `${label}.extraPrices`, true)
      ).map((value, priceIndex) => {
        if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
          throw new Error(`Invalid approved ad route: ${label}.extraPrices[${priceIndex}] must be a positive integer`);
        }
        return value;
      });

      const bundles = (item.bundles === undefined
        ? []
        : array(item.bundles, `${label}.bundles`, true)
      ).map((bundleValue, bundleIndex) => {
        const bundleLabel = `${label}.bundles[${bundleIndex}]`;
        const bundle = record(bundleValue, bundleLabel);
        const total = numberField(bundle, "total", bundleLabel);
        const lines = array(bundle.lines, `${bundleLabel}.lines`, false).map((lineValue, lineIndex) => {
          const lineLabel = `${bundleLabel}.lines[${lineIndex}]`;
          const line = record(lineValue, lineLabel);
          const quantity = numberField(line, "quantity", lineLabel);
          const price = numberField(line, "price", lineLabel);
          if (!Number.isInteger(quantity) || quantity < 1 || !Number.isInteger(price) || price <= 0) {
            throw new Error(`Invalid approved ad route: ${lineLabel} has invalid quantity or price`);
          }
          return { sku: nonEmptyString(line.sku, `${lineLabel}.sku`), quantity, price };
        });
        if (lines.length < 2 || lines.reduce((sum, line) => sum + line.price, 0) !== total) {
          throw new Error(`Invalid approved ad route: ${bundleLabel} lines must be 2+ and sum to total`);
        }
        return { total, lines };
      });
      const bundleTotals = bundles.map((bundle) => bundle.total);
      if (new Set(bundleTotals).size !== bundleTotals.length || bundleTotals.some((total) => offers.some((offer) => offer.price === total))) {
        throw new Error(`Invalid approved ad route: ${label} bundle totals must be unique`);
      }

      return {
        adId,
        productName: stringField(item, "productName", label),
        allowedSkus,
        shades,
        customerTerms,
        offers,
        ...(extraPrices.length === 0 ? {} : { extraPrices }),
        ...(bundles.length === 0 ? {} : { bundles }),
        sourceId: stringField(item, "sourceId", label),
      };
    },
  );

  const adIds = routes.map((route) => route.adId);
  if (new Set(adIds).size !== adIds.length) {
    throw new Error("Invalid approved ad routes: ad IDs must be unique");
  }
  return routes;
}

export function parseRuntimeKnowledge(
  productsDocument: unknown,
  offersDocument: unknown,
  policiesDocument: unknown,
  adRoutesDocument: unknown,
): RuntimeKnowledge {
  const products = parseProducts(productsDocument);
  const productSkus = products.map((product) => product.sku);
  if (new Set(productSkus).size !== productSkus.length) {
    throw new Error("Invalid approved catalog fixture: product SKUs must be unique");
  }
  const offers = parseOffers(offersDocument);
  const policies = parsePolicies(policiesDocument);
  return {
    products,
    offers,
    ...policies,
    adRoutes: parseAdRoutes(adRoutesDocument).map((route) =>
      withCatalogPrices(route, offers),
    ),
  };
}

function withCatalogPrices(route: RuntimeAdRoute, offers: RuntimeOffer[]): RuntimeAdRoute {
  if (route.offers.length > 0) return route;
  const termsBySku = route.allowedSkus.map((sku) =>
    offers
      .filter((offer) => offer.sku === sku && offer.status === "active")
      .sort((left, right) => left.quantity - right.quantity),
  );
  const first = termsBySku[0] ?? [];
  if (first.length === 0) {
    throw new Error(
      `Invalid approved ad route: ${route.adId} has no active catalog offers for ${route.allowedSkus[0]}`,
    );
  }
  const signature = (terms: RuntimeOffer[]) =>
    terms.map((offer) => `${offer.quantity}:${offer.price}:${offer.deliveryIncluded}`).join("|");
  if (termsBySku.some((terms) => signature(terms) !== signature(first))) {
    throw new Error(`Invalid approved ad route: ${route.adId} variants have different catalog prices`);
  }
  return {
    ...route,
    offers: first.map((offer) => ({
      quantity: offer.quantity,
      price: offer.price,
      deliveryIncluded: offer.deliveryIncluded,
    })),
  };
}

function readJson(baseDir: string, key: RuntimeKnowledgeFileKey): unknown {
  const fileName = runtimeKnowledgeFileName(key);
  const filePath = runtimeKnowledgeFilePath(baseDir, key);
  let contents: string;
  try {
    contents = readFileSync(filePath, "utf8");
  } catch {
    throw new Error(`Unable to read approved catalog fixture: ${fileName}`);
  }
  try {
    return JSON.parse(contents) as unknown;
  } catch {
    throw new Error(`Invalid JSON in approved catalog fixture: ${fileName}`);
  }
}

export function loadRuntimeKnowledge(baseDir: string): RuntimeKnowledge {
  const knowledge = parseRuntimeKnowledge(
    readJson(baseDir, "products"),
    readJson(baseDir, "offers"),
    readJson(baseDir, "policies"),
    readJson(baseDir, "adRoutes"),
  );
  try {
    const playbook = readFileSync(
      runtimeKnowledgeFilePath(baseDir, "playbook"),
      "utf8",
    ).trim();
    return playbook.length === 0 ? knowledge : { ...knowledge, playbook };
  } catch {
    return knowledge;
  }
}

function normalizeName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("ro")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function explicitlyMentionedProducts(
  messages: readonly RuntimeMessage[],
  products: readonly RuntimeProduct[],
): RuntimeProduct[] {
  const customerText = messages
    .filter((message) => message.role === "customer")
    .map((message) => message.text)
    .join("\n");
  return products.filter((product) => {
    if (product.status !== "active") return false;
    const skuPattern = new RegExp(
      `(^|[^\\p{L}\\p{N}])${escapeRegExp(product.sku)}($|[^\\p{L}\\p{N}])`,
      "iu",
    );
    return skuPattern.test(customerText);
  });
}

function canonicallyNamedProducts(
  messages: readonly RuntimeMessage[],
  products: readonly RuntimeProduct[],
): RuntimeProduct[] {
  const customerText = normalizeName(
    messages
      .filter((message) => message.role === "customer")
      .map((message) => message.text)
      .join("\n"),
  );
  const paddedText = ` ${customerText} `;
  return products.filter((product) => {
    if (product.status !== "active") return false;
    const canonicalName = normalizeName(product.name);
    return canonicalName.length > 0 && paddedText.includes(` ${canonicalName} `);
  });
}

function ambiguousMultiProductRequest(
  messages: readonly RuntimeMessage[],
  knowledge: RuntimeKnowledge,
): { terms: string[]; details: string } | undefined {
  // O listă multiprodus trebuie să conțină cel puțin două linii explicite în
  // același mesaj. Nu acumulăm numere din istoria conversației: expresii ca
  // „am mai luat de 2 ori” și repetarea „2 bucăți, cu livrare” nu sunt produse.
  const linePattern = /(?:^|[^\p{L}\p{N}])\d{1,2}\s*(?:(?:buc(?:ăți|ati|ată|ata|ați|ati)?|шт(?:ука|уки|ук)?|штуки?)\s*(?:(?:cu|de|шт)\s+)?|(?:cu|de|шт)\s+)([\p{L}\p{N}][^,;\n.!?؟]*)/giu;
  const lines = messages
    .filter((message) => message.role === "customer")
    .map((message) => [...message.text.matchAll(linePattern)]
      .map((match) => ({
        term: match[1]?.trim(),
        clientText: match[0]?.trim().replace(/^[,;\s]+/u, ""),
      }))
      .filter((line): line is { term: string; clientText: string } =>
        line.term !== undefined && line.term.length > 0 &&
        line.clientText !== undefined && line.clientText.length > 0,
      ))
    .find((messageLines) => messageLines.length >= 2);
  if (lines === undefined) return undefined;

  const unresolved = lines.flatMap(({ term }) => {
    const normalizedTerm = normalizeName(term);
    const matches = knowledge.products
      .filter((product) => product.status === "active")
      .filter((product) => ` ${normalizeName(product.name)} `.includes(` ${normalizedTerm} `));
    return matches.length === 1
      ? []
      : [{ term, skus: matches.map((product) => product.sku) }];
  });
  if (unresolved.length === 0) return undefined;
  const terms = [...new Set(unresolved.map((entry) => entry.term))];
  return {
    terms,
    details: `client_text=${lines.map((line) => line.clientText).join(", ")}; unresolved=${unresolved
      .map((entry) => `${entry.term}[${entry.skus.join("|") || "no_catalog_match"}]`)
      .join(";")}`,
  };
}

function usagePolicyForSku(
  knowledge: RuntimeKnowledge,
  sku: string | undefined,
): RuntimeUsagePolicy | undefined {
  return sku === undefined
    ? undefined
    : knowledge.usageBySku?.find((policy) => policy.sku === sku);
}

function explicitQuantity(
  messages: readonly RuntimeMessage[],
  allowedQuantities?: ReadonlySet<number>,
): number | undefined {
  for (const message of [...messages].reverse()) {
    if (message.role !== "customer") continue;
    const text = message.text.trim();
    const unitMatch = text.match(
      /(?:^|[^\p{L}\p{N}])(\d+)\s*(?:buc(?:ăți|ati|ată|ata)?|шт(?:ука|уки|ук)?)(?=$|[^\p{L}\p{N}])/iu,
    );
    // Un număr singur e cantitate numai cu 1–2 cifre; altfel e telefon sau cod.
    const standaloneMatch = text.match(/(?:^|[,;]\s*)(\d{1,2})\s*[.!?]*$/u);
    const pricedBundleMatch = text.match(/^\s*(\d+)\b.*\b\d+\s*(?:lei|mdl|лей|лея|леев)\b/iu);
    for (const match of [unitMatch, standaloneMatch, pricedBundleMatch]) {
      if (match === null) continue;
      const quantity = Number(match[1]);
      if (
        Number.isSafeInteger(quantity) &&
        quantity > 0 &&
        (allowedQuantities === undefined || allowedQuantities.has(quantity))
      ) {
        return quantity;
      }
    }
  }
  return undefined;
}

const productCategoryPatterns = [
  ["avocado", /\bavocado\b/iu],
  ["stick", /\b(?:stick|kakashow)\b/iu],
  ["fond-ten", /\bfond\s+de\s+ten\b|\bcrem[ăa]\s+tonal[ăa]?\b/iu],
  ["ruj", /\bruj(?:uri|urile)?\b|\bpomad[ăa]\b|\bпомад/iu],
  ["spray", /\b(?:spray|sprai)(?:ul)?\b|\bспрей/iu],
  ["keratin", /\bkeratin/iu],
  ["paleta-sprancene", /\bpalet[ăa].*\bspr[âa]ncen/iu],
  ["sampon", /\b(?:șampon|sampon|шампун)/iu],
  ["rimel", /\b(?:rimel|mascara|тушь)\b/iu],
] as const;

function productCategories(text: string): Set<string> {
  return new Set(
    productCategoryPatterns
      .filter(([, pattern]) => pattern.test(text))
      .map(([category]) => category),
  );
}

function conflictsWithAdRoute(
  messages: readonly RuntimeMessage[],
  route: RuntimeAdRoute,
): boolean {
  const customerText = messages
    .filter((message) => message.role === "customer")
    .map((message) => message.text)
    .join("\n");
  const mentioned = productCategories(customerText);
  if (mentioned.size === 0) return false;
  const allowed = productCategories(route.customerTerms.join("\n"));
  return [...mentioned].some((category) => !allowed.has(category));
}

function resolvedProduct(
  messages: readonly RuntimeMessage[],
  knowledge: RuntimeKnowledge,
): RuntimeProduct | undefined {
  const explicitMatches = explicitlyMentionedProducts(messages, knowledge.products);
  if (explicitMatches.length > 0) {
    return explicitMatches.length === 1 ? explicitMatches[0] : undefined;
  }
  const nameMatches = canonicallyNamedProducts(messages, knowledge.products);
  return nameMatches.length === 1 ? nameMatches[0] : undefined;
}

function adRouteShadeSku(
  messages: readonly RuntimeMessage[],
  route: RuntimeAdRoute,
): string | undefined {
  const customerText = ` ${normalizeName(
    messages
      .filter((message) => message.role === "customer")
      .map((message) => message.text)
      .join("\n"),
  )} `;
  const matchedSkus = Object.entries(route.shades)
    .filter(([shade]) => {
      const normalizedShade = normalizeName(shade);
      return normalizedShade.length > 0 && customerText.includes(` ${normalizedShade} `);
    })
    .map(([, sku]) => sku);
  return matchedSkus.length === 1 ? matchedSkus[0] : undefined;
}

function sortedByQuantity(offers: RuntimeOffer[]): RuntimeOffer[] {
  return [...offers].sort((left, right) => left.quantity - right.quantity);
}

function contextForAdRoute(
  messages: readonly RuntimeMessage[],
  route: RuntimeAdRoute,
  knowledge: RuntimeKnowledge,
): RuntimeContext {
  if (conflictsWithAdRoute(messages, route)) {
    return {
      knownOrder: {},
      catalogOffers: [],
      rules: [],
      allowedSkus: [],
      variantLabels: {},
      contradictorySource: true,
      priceList: [],
    };
  }
  // Cantitatea intră în comandă numai când o spune clientul; prețul de bază rămâne cel de 1 bucată.
  const chosenQuantity =
    route.offers.length === 1
      ? route.offers[0]!.quantity
      : explicitQuantity(messages, new Set(route.offers.map((offer) => offer.quantity)));
  const quantity = chosenQuantity ?? 1;
  const matchedShadeSku = adRouteShadeSku(messages, route);
  const selectedSku =
    route.allowedSkus.length === 1 ? route.allowedSkus[0] : matchedShadeSku;
  const allowedSkus =
    selectedSku === undefined ? route.allowedSkus : [selectedSku];
  const offer = route.offers.find((candidate) => candidate.quantity === quantity);
  const variantLabels = Object.fromEntries(
    Object.entries(route.shades)
      .filter(([, sku]) => allowedSkus.includes(sku))
      .map(([label, sku]) => [sku, label]),
  );
  const catalogOffers: RuntimeOffer[] =
    offer === undefined
      ? []
      : allowedSkus.map((sku) => ({
          sku,
          quantity: offer.quantity,
          price: offer.price,
          deliveryIncluded: offer.deliveryIncluded,
          status: "active",
          sourceId: route.sourceId,
        }));

  const priceListSku = selectedSku ?? allowedSkus[0];
  const priceList: RuntimeOffer[] =
    priceListSku === undefined
      ? []
      : sortedByQuantity(
          route.offers.map((candidate) => ({
            sku: priceListSku,
            quantity: candidate.quantity,
            price: candidate.price,
            deliveryIncluded: candidate.deliveryIncluded,
            status: "active",
            sourceId: route.sourceId,
          })),
        );
  const usagePolicy = usagePolicyForSku(knowledge, selectedSku);
  return {
    knownOrder: {
      productName: route.productName,
      ...(selectedSku === undefined ? {} : { productSku: selectedSku }),
      ...(chosenQuantity === undefined ? {} : { quantity: chosenQuantity }),
    },
    catalogOffers,
    rules: [],
    allowedSkus,
    variantLabels,
    contradictorySource: false,
    priceList,
    ...(usagePolicy === undefined ? {} : { usagePolicy }),
  };
}

export function resolveRuntimeContext(
  messages: readonly RuntimeMessage[],
  knowledge: RuntimeKnowledge,
  options: { adId?: string } = {},
): RuntimeContext {
  const ambiguous = ambiguousMultiProductRequest(messages, knowledge);
  if (ambiguous !== undefined) {
    return {
      knownOrder: {},
      catalogOffers: [],
      rules: [],
      allowedSkus: [],
      variantLabels: {},
      contradictorySource: false,
      priceList: [],
      handoffReason: "ambiguous_multi_product",
      handoffDetails: ambiguous.details,
      ambiguousProductTerms: ambiguous.terms,
    };
  }
  if (typeof options.adId === "string") {
    const route = knowledge.adRoutes.find((candidate) => candidate.adId === options.adId);
    if (route !== undefined) return contextForAdRoute(messages, route, knowledge);
    // An unknown ad may carry different terms from generic catalog pricing.
    // Missing approved mapping is an internal context gap, not a client error.
    return {
      knownOrder: {},
      catalogOffers: [],
      rules: [],
      allowedSkus: [],
      variantLabels: {},
      contradictorySource: false,
      priceList: [],
    };
  }

  const product = resolvedProduct(messages, knowledge);
  if (product === undefined) {
    return {
      knownOrder: {},
      catalogOffers: [],
      rules: [],
      allowedSkus: [],
      variantLabels: {},
      contradictorySource: false,
      priceList: [],
    };
  }
  return contextForProduct(messages, knowledge, product);
}

function contextForProduct(
  messages: readonly RuntimeMessage[],
  knowledge: RuntimeKnowledge,
  product: RuntimeProduct,
): RuntimeContext {
  const chosenQuantity = explicitQuantity(messages);
  const quantity = chosenQuantity ?? 1;
  const rules = knowledge.rules.filter((rule) =>
    rule.skus.some((policySku) => policyMentionsSku(policySku, product.sku)),
  );
  const usagePolicy = usagePolicyForSku(knowledge, product.sku);
  return {
    knownOrder: {
      productName: product.name,
      productSku: product.sku,
      ...(chosenQuantity === undefined ? {} : { quantity: chosenQuantity }),
    },
    catalogOffers: knowledge.offers.filter(
      (offer) =>
        offer.sku === product.sku &&
        offer.status === "active" &&
        offer.quantity === quantity,
    ),
    rules,
    allowedSkus: [product.sku],
    variantLabels: {},
    contradictorySource: false,
    ...(usagePolicy === undefined ? {} : { usagePolicy }),
    priceList: sortedByQuantity(
      knowledge.offers.filter(
        (offer) => offer.sku === product.sku && offer.status === "active",
      ),
    ),
  };
}
