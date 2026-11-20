import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import JSZip from "jszip";

type CellValue = string | number | null;
type SourceRecord = Record<string, CellValue>;

export interface ProductFixture {
  sku: string;
  name: string;
  description: string;
  basePrice: number;
  status: "active" | "inactive";
  sourceId: string;
}

export interface ProductOfferFixture {
  sku: string;
  quantity: 1 | 2 | 3;
  price: number;
  deliveryIncluded: boolean;
  status: "active" | "inactive";
  sourceId: string;
}

export interface DialogueFixture {
  id: string;
  language: "RO" | "RU";
  type: string;
  context: string;
  skuRefs: string[];
  clientDialogue: string;
  expectedAction: string;
  expectedReply: string;
  handoff: "DA" | "NU" | "CONDIȚIONAT";
  passCriteria: string;
  forbiddenReply: string;
}

export interface B02FixtureBundle {
  source: {
    workbookPath: string;
    sha256: string;
  };
  products: ProductFixture[];
  offers: {
    productOffers: ProductOfferFixture[];
    upsellRules: SourceRecord[];
  };
  policies: {
    usageBySku: SourceRecord[];
    faq: SourceRecord[];
    claimControls: SourceRecord[];
    approvedResponses: SourceRecord[];
    handoffRules: SourceRecord[];
  };
  dialogues: DialogueFixture[];
}

export interface BundleValidationIssue {
  code: string;
  detail: string;
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, decimal: string) =>
      String.fromCodePoint(Number.parseInt(decimal, 10)),
    )
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function attributes(fragment: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of fragment.matchAll(/([\w:]+)="([^"]*)"/g)) {
    result[match[1]!] = decodeXml(match[2]!);
  }
  return result;
}

function normalized(value: string): string {
  if (value.trim().toLocaleLowerCase("ru") === "русский") return "russkii";
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function columnIndex(reference: string): number {
  const letters = reference.match(/^[A-Z]+/i)?.[0]?.toUpperCase() ?? "";
  let result = 0;
  for (const letter of letters) result = result * 26 + letter.charCodeAt(0) - 64;
  return result - 1;
}

async function workbookSheets(
  bytes: Buffer,
): Promise<Map<string, CellValue[][]>> {
  const zip = await JSZip.loadAsync(bytes);
  const sharedXml = await zip.file("xl/sharedStrings.xml")?.async("text");
  const sharedStrings = [...(sharedXml ?? "").matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map(
    (match) =>
      [...match[1]!.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)]
        .map((text) => decodeXml(text[1]!))
        .join(""),
  );
  const workbookXml = await zip.file("xl/workbook.xml")?.async("text");
  const relationsXml = await zip.file("xl/_rels/workbook.xml.rels")?.async("text");
  if (workbookXml === undefined || relationsXml === undefined) {
    throw new Error("invalid_xlsx_workbook_structure");
  }
  const targets = new Map<string, string>();
  for (const match of relationsXml.matchAll(/<(?:\w+:)?Relationship\b([^>]*)\/?\s*>/g)) {
    const attrs = attributes(match[1]!);
    if (attrs.Id !== undefined && attrs.Target !== undefined) {
      targets.set(attrs.Id, attrs.Target.replace(/^\//, ""));
    }
  }

  const sheets = new Map<string, CellValue[][]>();
  for (const match of workbookXml.matchAll(/<(?:\w+:)?sheet\b([^>]*)\/?\s*>/g)) {
    const attrs = attributes(match[1]!);
    const name = attrs.name;
    const relationshipId = attrs["r:id"];
    const target = relationshipId === undefined ? undefined : targets.get(relationshipId);
    if (name === undefined || target === undefined) continue;
    const path = target.startsWith("xl/") ? target : `xl/${target}`;
    const sheetXml = await zip.file(path)?.async("text");
    if (sheetXml === undefined) throw new Error(`missing_sheet_xml:${name}`);
    const rows: CellValue[][] = [];
    for (const rowMatch of sheetXml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
      const row: CellValue[] = [];
      for (const cellMatch of rowMatch[1]!.matchAll(
        /<(?:\w+:)?c\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?c>/g,
      )) {
        const cellAttrs = attributes(cellMatch[1]!);
        const index = columnIndex(cellAttrs.r ?? "A1");
        const body = cellMatch[2]!;
        const raw = body.match(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/)?.[1];
        let value: CellValue = null;
        if (cellAttrs.t === "s" && raw !== undefined) {
          value = sharedStrings[Number(raw)] ?? "";
        } else if (cellAttrs.t === "inlineStr") {
          value = [...body.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)]
            .map((text) => decodeXml(text[1]!))
            .join("");
        } else if (raw !== undefined) {
          const decoded = decodeXml(raw);
          const numeric = Number(decoded);
          value = cellAttrs.t === "str" || !Number.isFinite(numeric) ? decoded : numeric;
        }
        row[index] = value;
      }
      rows.push(row);
    }
    sheets.set(name, rows);
  }
  return sheets;
}

function tableRecords(
  sheets: Map<string, CellValue[][]>,
  sheetName: string,
  requiredHeaders: string[],
): SourceRecord[] {
  const rows = sheets.get(sheetName);
  if (rows === undefined) throw new Error(`missing_sheet:${sheetName}`);
  const headerIndex = rows.findIndex((row) => {
    const found = new Set(row.map((value) => normalized(String(value ?? ""))));
    return requiredHeaders.every((header) => found.has(header));
  });
  if (headerIndex < 0) throw new Error(`missing_headers:${sheetName}`);
  const headers = rows[headerIndex]!.map((value) => normalized(String(value ?? "")));
  return rows
    .slice(headerIndex + 1)
    .filter((row) => row.some((value) => value !== null && String(value).trim() !== ""))
    .map((row) =>
      Object.fromEntries(
        headers
          .map((header, index) => [header, row[index] ?? null] as const)
          .filter(([header]) => header.length > 0),
      ),
    );
}

function text(record: SourceRecord, key: string): string {
  return String(record[key] ?? "").trim();
}

function number(record: SourceRecord, key: string): number {
  const value = Number(record[key]);
  if (!Number.isFinite(value)) throw new Error(`invalid_number:${key}`);
  return value;
}

function skuReferences(context: string, knownSkus: ReadonlySet<string>): string[] {
  const compact = context.replaceAll(" ", "");
  const parts = compact.split("/");
  const first = parts[0] ?? "";
  const prefix = first.includes("-") ? first.slice(0, first.lastIndexOf("-")) : "";
  const candidates = parts.map((part, index) =>
    index > 0 && part.startsWith("-") && prefix.length > 0 ? `${prefix}${part}` : part,
  );
  return [...new Set(candidates.filter((candidate) => knownSkus.has(candidate)))];
}

export function validateB02Bundle(
  bundle: B02FixtureBundle,
): BundleValidationIssue[] {
  const issues: BundleValidationIssue[] = [];
  const skuSet = new Set<string>();
  for (const product of bundle.products) {
    if (skuSet.has(product.sku)) {
      issues.push({ code: "duplicate_sku", detail: product.sku });
    }
    skuSet.add(product.sku);
  }
  const offerKeys = new Set<string>();
  for (const offer of bundle.offers.productOffers) {
    if (offer.status !== "active") continue;
    const key = `${offer.sku}:${offer.quantity}`;
    if (offerKeys.has(key)) {
      issues.push({ code: "duplicate_active_offer", detail: key });
    }
    offerKeys.add(key);
    if (!Number.isFinite(offer.price) || offer.price <= 0) {
      issues.push({ code: "invalid_active_offer_price", detail: key });
    }
  }
  if (bundle.dialogues.length !== 30) {
    issues.push({ code: "dialogue_count", detail: String(bundle.dialogues.length) });
  }
  for (const dialogue of bundle.dialogues) {
    if (!(["RO", "RU"] as const).includes(dialogue.language)) {
      issues.push({ code: "invalid_dialogue_language", detail: dialogue.id });
    }
    if (dialogue.expectedReply.trim().length === 0) {
      issues.push({ code: "missing_expected_reply", detail: dialogue.id });
    }
    for (const sku of dialogue.skuRefs) {
      if (!skuSet.has(sku)) issues.push({ code: "unknown_dialogue_sku", detail: `${dialogue.id}:${sku}` });
    }
  }
  return issues;
}

export async function exportB02(workbookPath: string): Promise<B02FixtureBundle> {
  const bytes = await readFile(workbookPath);
  const sheets = await workbookSheets(bytes);
  const master = tableRecords(sheets, "Master SKU-Preț-Oferte", [
    "sku",
    "denumire",
    "descriere_aprobata",
    "pret_baza",
  ]);
  const products: ProductFixture[] = master.map((record) => ({
    sku: text(record, "sku"),
    name: text(record, "denumire"),
    description: text(record, "descriere_aprobata"),
    basePrice: number(record, "pret_baza"),
    status: text(record, "status") === "OK" ? "active" : "inactive",
    sourceId: text(record, "sursa"),
  }));
  const productOffers: ProductOfferFixture[] = products.flatMap((product) => {
    const status = product.status;
    return [
      {
        sku: product.sku,
        quantity: 1 as const,
        price: Math.round(product.basePrice + 40),
        deliveryIncluded: false,
        status,
        sourceId: product.sourceId,
      },
      {
        sku: product.sku,
        quantity: 2 as const,
        price: Math.round(product.basePrice * 1.8),
        deliveryIncluded: true,
        status,
        sourceId: product.sourceId,
      },
      {
        sku: product.sku,
        quantity: 3 as const,
        price: Math.round(product.basePrice * 2.2),
        deliveryIncluded: true,
        status,
        sourceId: product.sourceId,
      },
    ];
  });
  const dialogueRows = tableRecords(sheets, "Dialoguri test RO-RU", [
    "id",
    "limba",
    "dialog_client",
    "raspuns_asteptat",
  ]);
  const knownSkus = new Set(products.map((product) => product.sku));
  const dialogues: DialogueFixture[] = dialogueRows.map((record) => {
    const language = text(record, "limba");
    if (language !== "RO" && language !== "RU") {
      throw new Error(`invalid_dialogue_language:${text(record, "id")}`);
    }
    const handoff = text(record, "predare_om");
    if (handoff !== "DA" && handoff !== "NU" && handoff !== "CONDIȚIONAT") {
      throw new Error(`invalid_handoff:${text(record, "id")}`);
    }
    const context = text(record, "context_sku");
    return {
      id: text(record, "id"),
      language,
      type: text(record, "tip"),
      context,
      skuRefs: skuReferences(context, knownSkus),
      clientDialogue: text(record, "dialog_client"),
      expectedAction: text(record, "actiune_asteptata"),
      expectedReply: text(record, "raspuns_asteptat"),
      handoff,
      passCriteria: text(record, "criteriu_de_trecere"),
      forbiddenReply: text(record, "raspuns_interzis"),
    };
  });
  const bundle: B02FixtureBundle = {
    source: {
      workbookPath: resolve(workbookPath),
      sha256: createHash("sha256").update(bytes).digest("hex").toUpperCase(),
    },
    products,
    offers: {
      productOffers,
      upsellRules: tableRecords(sheets, "Upsell-Cross-sell", [
        "id",
        "tip",
        "conditie",
        "actiune",
      ]),
    },
    policies: {
      usageBySku: tableRecords(sheets, "Utilizare SKU", ["sku", "instructiune_verificata"]),
      faq: tableRecords(sheets, "FAQ", ["id", "intrebarea_clientului"]),
      claimControls: tableRecords(sheets, "Control afirmații", ["categorie", "permis", "interzis"]),
      approvedResponses: tableRecords(sheets, "Răspunsuri pilot RO-RU", ["id", "romana", "russkii"]),
      handoffRules: tableRecords(sheets, "Predare operator", ["id", "situatie", "declansator"]),
    },
    dialogues,
  };
  const issues = validateB02Bundle(bundle);
  if (issues.length > 0) throw new Error(`invalid_b02_bundle:${JSON.stringify(issues)}`);
  return bundle;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const workbookPath = resolve(
    process.cwd(),
    "..",
    "..",
    "outputs",
    "01a0f0fc-3d1d-7572-9488-ad90fcd703a9",
    "B02_product_price_offer_master_v1.xlsx",
  );
  const bundle = await exportB02(workbookPath);
  await writeJson(resolve("fixtures/catalog/products.json"), {
    source: bundle.source,
    products: bundle.products,
  });
  await writeJson(resolve("fixtures/catalog/offers.json"), {
    source: bundle.source,
    offers: bundle.offers,
  });
  await writeJson(resolve("fixtures/catalog/policies.json"), {
    source: bundle.source,
    policies: bundle.policies,
  });
  await writeJson(resolve("fixtures/dialogues/b02-30.json"), {
    source: bundle.source,
    dialogues: bundle.dialogues,
  });
  process.stdout.write(
    `Exported ${bundle.products.length} products, ${bundle.offers.productOffers.length} product offers, and ${bundle.dialogues.length} dialogues.\n`,
  );
}

const entry = process.argv[1] === undefined ? "" : resolve(process.argv[1]);
if (fileURLToPath(import.meta.url) === entry) {
  await main();
}
