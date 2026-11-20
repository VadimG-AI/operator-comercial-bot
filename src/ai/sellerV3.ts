import { z } from "zod";

import { SELLER_V3_STAGE_VALUES } from "./salesStage.js";
import type { RuntimeKnowledge, RuntimeOffer, RuntimeProduct } from "./runtimeKnowledge.js";
import type { DecisionValidationIssue, ModelFactUsed, SellerDecision, TokenUsage } from "./types.js";
import type { ProductPageContext } from "./productPage.js";
import { requiresCustomerProvidedFullName } from "../orders/deliveryPolicy.js";

// Vânzătorul v3 (03.11.2026, decizia proprietarului): modelul citește toată discuția și decide
// singur produsul, cantitatea, etapa și răspunsul. Codul nu mai decide prin cuvinte-cheie;
// verifică numai ce trebuie să fie adevărat: prețurile din foaie, cuvintele interzise, limba.

export const SINGLE_UNIT_DELIVERY_FEE_LEI = 40;

// `at`: data și ora mesajului (Chișinău), ca modelul să știe ce s-a spus azi și ce acum câteva zile.
export type SellerV3Message = { role: "client" | "pagina"; text: string; at?: string };

export function chisinauStamp(date: Date): string {
  return date.toLocaleString("ro-MD", {
    timeZone: "Europe/Chisinau",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export type CatalogLine = {
  sku: string;
  title: string;
  offers: Array<{ quantity: number; price: number; deliveryIncluded: boolean }>;
  sourceId: string;
  descriptionSourceId?: string;
  description?: string;
};

export type AdProductHint = {
  productName: string;
  skus: string[];
  shades: Record<string, string>;
  offers: Array<{ quantity: number; price: number; deliveryIncluded: boolean }>;
  extraPrices?: number[];
  bundles?: Array<{ total: number; lines: Array<{ sku: string; quantity: number; price: number }> }>;
  description?: string;
  sourceId: string;
};

export type ProductKnowledgeSource = {
  sourceId: string;
  text: string;
};

export type SellerV3Input = {
  messages: SellerV3Message[];
  playbook: string;
  catalog: CatalogLine[];
  knowledgeSources?: ProductKnowledgeSource[];
  adProduct?: AdProductHint;
  // Titlul reclamei ajunge la agent chiar dacă ad_id-ul este nou și nu are rută manuală.
  adSearchHint?: string;
  // Context citit automat din linkul landingului transmis de Meta în cardul reclamei.
  adPage?: ProductPageContext;
  // Comentariul este doar declanșator; răspunsul rezultat se trimite privat în Messenger.
  commentEntry?: boolean;
  // Plasa de siguranță a codului: reclamație sau cerere de om → predare, indiferent de model.
  mustHandOff?: string;
  // Revenire după tăcerea clientului (playbook 28): pasul 1 la 2 ore, pasul 2 la 23 de ore.
  followUpStep?: 1 | 2;
  previousIssues?: DecisionValidationIssue[];
  // Numele afișat de Meta; se folosește la înregistrare fără a-l cere din nou clientului.
  customerProfileName?: string;
};

export type KnowledgeQuote = {
  sourceId: string;
  quote: string;
};

export const sellerV3DecisionSchema = z.object({
  understanding: z.object({
    productSku: z.string().nullable(),
    quantity: z.number().int().nullable(),
    acceptedOfferTotal: z.number().nullable(),
    stage: z.enum(SELLER_V3_STAGE_VALUES),
    customerAlreadyGave: z.array(z.enum(["name", "phone", "address", "quantity"])),
  }),
  action: z.enum(["reply", "handoff", "none"]),
  handoffReason: z.string().nullable(),
  language: z.enum(["RO", "RU"]),
  replyText: z.string(),
  pricesUsed: z.array(z.number()),
  knowledgeQuotes: z.array(z.object({ sourceId: z.string(), quote: z.string() })),
});

type SellerV3ModelDecision = z.infer<typeof sellerV3DecisionSchema>;
// Modelul trimite mereu acceptedOfferTotal (schema strictă); în cod lipsa lui înseamnă „necunoscut”.
export type SellerV3Decision = Omit<SellerV3ModelDecision, "understanding"> & {
  understanding: Omit<SellerV3ModelDecision["understanding"], "acceptedOfferTotal"> & {
    acceptedOfferTotal?: number | null;
  };
  tokenUsage: TokenUsage;
};

export type SellerV3Client = {
  decideV3(input: SellerV3Input): Promise<SellerV3Decision>;
};

function cleanTitle(text: string): string {
  // Proprietarul (13.10, playbook 8): fără „fungi” și fără brandurile KAKASHOW / ELAIMEI.
  return text
    .replace(/\b\S*fung\S*\s*/giu, "")
    .replace(/\b(?:KAKASHOW|ELAIMEI)\b\s*/giu, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildCatalog(knowledge: RuntimeKnowledge): CatalogLine[] {
  return knowledge.products
    .filter((product) => product.status === "active")
    .map((product: RuntimeProduct) => {
      const offers = knowledge.offers
        .filter((offer: RuntimeOffer) => offer.sku === product.sku && offer.status === "active")
        .sort((left, right) => left.quantity - right.quantity);
      return {
        sku: product.sku,
        // Numele canonic este cheia de căutare (ex. „Crema dragon”). Descrierea poate începe
        // generic și nu trebuie să înlocuiască numele produsului.
        title: cleanTitle(product.name),
        offers: offers.map((offer) => ({
          quantity: offer.quantity,
          price: offer.price,
          deliveryIncluded: offer.deliveryIncluded,
        })),
        sourceId: offers[0]?.sourceId ?? product.sourceId,
        descriptionSourceId: product.sourceId,
        description: product.description ?? "",
      };
    })
    .filter((line) => line.offers.length > 0);
}

export function buildProductKnowledgeSources(knowledge: RuntimeKnowledge): ProductKnowledgeSource[] {
  return knowledge.products
    .filter((product) => product.status === "active")
    .map((product) => ({ sourceId: product.sourceId, text: product.description ?? "" }));
}

export function catalogText(catalog: readonly CatalogLine[]): string {
  return catalog
    .map(
      (line) =>
        `${line.sku} | ${line.title} | ` +
        line.offers
          .map(
            (offer) =>
              `${offer.quantity} buc ${offer.price} lei${
                offer.deliveryIncluded ? " livrare gratuită" : ` + livrare ${SINGLE_UNIT_DELIVERY_FEE_LEI} lei`
              }`,
          )
          .join("; "),
    )
    .join("\n");
}

export function sellerV3SystemPrompt(): string {
  return [
    "Ești vânzătorul Skin Look în Messenger (Moldova). Citești TOATĂ discuția: mesajele clientului și ale paginii (inclusiv răspunsurile automate ale reclamei, care sunt tot ale paginii).",
    "Înțelegi singur din discuție: ce produs vrea clientul (cuvintele clientului au prioritate față de reclama din care a venit), câte bucăți, ce date a dat deja, în ce etapă e și ce trebuie răspuns acum.",
    "Setează stage=order_complete numai după ce clientul a acceptat explicit oferta exactă pentru cantitatea aleasă și a dat toate datele cerute; simpla trimitere a numelui, telefonului sau adresei nu înseamnă acceptare. În acceptedOfferTotal scrii totalul exact al ofertei acceptate de client (de exemplu 590 pentru aparat sau 690 pentru setul din reclamă), altfel null. Oferta reclamei (offers, sets) are prioritate față de catalog; dacă prețul ofertei acceptate nu există nici în oferta reclamei, nici în catalog, alege action=handoff. Pentru order_complete alege action=none și nu trimite confirmare clientului; confirmarea rămâne manuală.",
    "Folosești playbookul proprietarului ca politică comercială, dar formulezi natural și răspunzi direct la întrebarea clientului, în limba ultimului mesaj (română sau rusă).",
    "Când discuția este despre un produs, caută-l singur cu search_catalog. Pentru produsul probabil, apelează get_product înainte să răspunzi; acolo găsești descrierea și ofertele exacte. Poți căuta din nou dacă primul rezultat nu este sigur.",
    "Dacă primești adPage, identifică produsul și oferta din pagina citită. Oferta landingului reclamei are prioritate față de catalog pentru acea reclamă. Nu cere clientului produsul deja identificat din adPage. Dacă denumirea exactă din landing nu corespunde sigur unui produs din catalog, nu ghici un SKU asemănător: păstrează productSku=null.",
    "Dacă adProduct lipsește, dar primești adSearchHint, folosește titlul reclamei ca indiciu și caută produsul în catalog; corectează singur greșelile evidente de scriere din titlu.",
    "Nu cere clientului să repete ce produs dorește când există adSearchHint. Dacă SKU-ul exact nu este sigur și întrebarea nu cere preț ori proprietăți specifice, spune natural «produsul din reclamă» și cere numai următorul câmp lipsă, de exemplu cantitatea.",
    "Răspunde la fiecare întrebare directă a clientului înainte să avansezi sau să închizi comanda. Dacă clientul trimite imediat după întrebare un mesaj scurt precum «da»/«да», iar pagina nu a răspuns încă la întrebare, mesajul scurt NU anulează întrebarea: răspunde la ea și păstrează cantitatea și celelalte date deja oferite.",
    "Livrările în Transnistria se fac numai prin Poșta Moldovei. Pentru Transnistria sau când clientul solicită livrare prin poștă, cere obligatoriu numele și prenumele clientului. În toate celelalte cazuri, dacă primești customerProfileName, folosește numele profilului Facebook sau Instagram și NU cere clientului numele.",
    "Nu preda operatorului doar fiindcă produsul exact nu este încă stabilit. La întrebări generale despre cum se comandă, livrare, poștă sau plată, răspunde din playbook și pune cel mult o întrebare utilă. Cere clarificarea produsului numai dacă informația solicitată depinde de produs.",
    "Când commentEntry=true, mesajul tău va fi trimis PRIVAT în Messenger, nu public sub comentariu. Pentru o întrebare, cerere de preț, livrare sau intenție de cumpărare răspunde direct folosind reclama/landingul. Pentru laudă, conversație între prieteni ori text fără cerere comercială alege action=none. Nu spune «v-am scris în privat», fiindcă replyText este deja mesajul privat.",
    "Prețurile le iei numai din rezultatul get_product sau din oferta reclamei. Nu inventa prețuri, produse, ingrediente, nuanțe, reduceri sau termene. Scrie toate prețurile pe care le spui în pricesUsed (inclusiv livrarea de 40 lei și totalurile).",
    "Pentru orice fapt despre produs în afara prețului (efect, compoziție, ingrediente, origine, dimensiune, volum, potrivire, utilizare sau altă proprietate), completează knowledgeQuotes cu un citat scurt copiat exact dintr-o sursă permisă și cu sourceId-ul acelei surse. Nu cita prețurile: validatorul le verifică numeric. knowledgeQuotes este numai metadată internă pentru audit. Nu include în replyText etichetele sourceId sau knowledgeQuotes și niciun ID de sursă; poți formula normal faptul pentru client, inclusiv propoziția factuală justificată.",
    "Nu scrie niciodată codurile interne (SKU) clientului. O singură întrebare pe mesaj. Fără markdown.",
    "action: reply = trimiți replyText; handoff = predai omului (playbook 4, 6, 26, 27 sau mustHandOff); none = nu trebuie trimis nimic (de exemplu la o revenire inutilă).",
    "Dacă primești previousIssues, corectează exact acele probleme.",
  ].join("\n");
}

// Cunoștințele fixe rămân compacte. Catalogul mare este accesat numai prin instrumente.
export function sellerV3AgentKnowledge(playbook: string, adProduct?: AdProductHint, adPage?: ProductPageContext): string {
  return [
    `PLAYBOOK\nsourceId=seller-playbook-v2\n${playbook}`,
    ...(adProduct === undefined
      ? []
      : [
          `PRODUSUL RECLAMEI (indiciu, nu înlocuiește ce cere clientul)\n${JSON.stringify({
            productName: adProduct.productName,
            skus: adProduct.skus,
            shades: adProduct.shades,
            offers: adProduct.offers,
            extraPrices: adProduct.extraPrices ?? [],
            sets: (adProduct.bundles ?? []).map((bundle) => ({ total: bundle.total, skus: bundle.lines.map((line) => line.sku) })),
            sourceId: adProduct.sourceId,
            description: adProduct.description ?? "",
          })}`,
        ]),
    ...(adPage === undefined
      ? []
      : [`LANDINGUL RECLAMEI (citit automat din link)\nsourceId=${adPage.sourceId}\nurl=${adPage.url}\ntitle=${adPage.title}\nprices=${adPage.prices.join(",")}\n${adPage.text}`]),
  ].join("\n\n");
}

export function sellerV3Knowledge(
  playbook: string,
  catalog: readonly CatalogLine[],
  adProduct?: AdProductHint,
  knowledgeSources?: readonly ProductKnowledgeSource[],
  adPage?: ProductPageContext,
): string {
  const { sources } = buildKnowledgeSourceMap(playbook, catalog, adProduct, knowledgeSources, adPage);
  const sourceSections = [...sources.entries()]
    .map(([sourceId, text]) => `sourceId=${sourceId}\n${text}`)
    .join("\n\n");
  return [
    "SOURCES (only these exact texts can support non-price product facts)",
    sourceSections,
    "CATALOG OFFERS (cod | produs | oferte)",
    catalogText(catalog),
    ...(adProduct === undefined
      ? []
      : [
          `AD PRODUCT\nproductName=${adProduct.productName}\nsourceId=${adProduct.sourceId}\n${sources.get(adProduct.sourceId) ?? ""}`,
        ]),
  ].join("\n\n");
}

function buildKnowledgeSourceMap(
  playbook: string,
  catalog: readonly CatalogLine[],
  adProduct?: AdProductHint,
  knowledgeSources?: readonly ProductKnowledgeSource[],
  adPage?: ProductPageContext,
): {
  sources: Map<string, string>;
  conflictingSourceIds: Set<string>;
} {
  const sourceTexts = new Map<string, string>();
  const conflictingSourceIds = new Set<string>();
  const addSource = (sourceId: string, text: string | undefined): void => {
    if (sourceId.trim().length === 0 || text === undefined || text.trim().length === 0) return;
    if (conflictingSourceIds.has(sourceId)) return;
    const existing = sourceTexts.get(sourceId);
    if (existing === undefined) {
      sourceTexts.set(sourceId, text);
    } else if (existing !== text) {
      sourceTexts.delete(sourceId);
      conflictingSourceIds.add(sourceId);
    }
  };

  addSource("seller-playbook-v2", playbook);
  if (knowledgeSources !== undefined) {
    for (const source of knowledgeSources) {
      addSource(source.sourceId, source.text);
    }
  } else {
    for (const line of catalog) {
      if (line.descriptionSourceId !== undefined) {
        addSource(line.descriptionSourceId, line.description);
      }
    }
  }
  if (adProduct !== undefined) addSource(adProduct.sourceId, adProduct.description);
  if (adPage !== undefined) addSource(adPage.sourceId, adPage.text);
  return { sources: sourceTexts, conflictingSourceIds };
}

function normalizeEvidenceWhitespace(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

// Modelul lipește uneori propoziții exacte din aceeași sursă, sărind una dintre ele
// (cazul Maria, 07.11). Fiecare propoziție rămâne verificată exact, cuvânt cu cuvânt.
function quoteFoundInSource(source: string, quote: string): boolean {
  if (source.includes(quote)) return true;
  const sentences = quote.split(/(?<=[.!?])\s+/u).filter((sentence) => sentence.length > 0);
  return sentences.length > 1 && sentences.every((sentence) => source.includes(sentence));
}

const PRODUCT_PROPERTY = /(?:hidrat\p{L}*|reduc\p{L}*|ridur\p{L}*|efect\p{L}*|compozi\p{L}*|ingredient\p{L}*|origin\p{L}*|fabricat\p{L}*|provenit\p{L}*|dimensi\p{L}*|mărim\p{L}*|marim\p{L}*|volum\p{L}*|potrivit\p{L}*\s+pentru|(?:^|[^\p{L}])potrivit(?:ă|i|e)?(?=$|[^\p{L}])|adecvat\p{L}*\s+(?:pentru|tenului|pielii|părului|parului)|utiliz\p{L}*|folos\p{L}*|aplic\p{L}*|mas\p{L}*|acțion\p{L}*|action\p{L}*|îmbunătăț\p{L}*|imbunatat\p{L}*|conține|contine|\d+(?:[.,]\d+)?\s*(?:g|gr|kg|mg|ml|cl|l|г|гр|кг|мг|мл|л)(?!\p{L})|pentru\s+(?:piele|ten|față|fata|păr|par|mâini|maini|copii|adulți|adulti)|пита\p{L}*|увлажня\p{L}*|уменьш\p{L}*|сокращ\p{L}*|морщин\p{L}*|эффект\p{L}*|состав\p{L}*|ингредиент\p{L}*|происхож\p{L}*|произвед\p{L}*|изготов\p{L}*|размер\p{L}*|об[ъь]ём\p{L}*|подход\p{L}*\s+(?:для|(?:(?:чувствительн|сух)\p{L}*\s+)?(?:кож\p{L}*|тен\p{L}*|лиц\p{L}*))|примен\p{L}*|использ\p{L}*|нанос\p{L}*|массир\p{L}*|содержит|для\s+(?:кож|лиц|волос|рук|дет|взросл)|утром|вечером)/iu;
const PRODUCT_FACT_QUESTION = /(?:^|[^\p{L}])(?:как\s+(?:использ|примен|действ|нанос)|из\s+чего|какой\s+состав|что\s+(?:содержит|делает)|какой\s+эффект|откуда|где\s+(?:произвед|изготов)|сколько\s*(?:мл|г|гр|об[ъь]ём)|подход\p{L}*\s+(?:ли\s+[^?]*?)?для|cum\s+(?:se\s+)?(?:folos|utiliz|aplic|acțion|action)|din\s+ce|ce\s+(?:compozi|ingredient|efect|conține|contine|face|dimensi|mărim|marim|volum)|de\s+unde|unde\s+(?:este\s+)?(?:fabricat|produs)|potrivit\p{L}*\s+pentru|ce\s+cantitate|câte\s+grame|cati\s+grame)/iu;
const PRICE_ONLY_WORDS = /(?:preț(?:ul|uri)?|pret(?:ul|uri)?|este|costă|costa|lei|mdl|лей|цена|стоимость|доставка|livrare|gratuită|gratuita|бесплатн\p{L}*)/giu;
const FIELD_COLLECTION_REPLY = /^\s*(?:(?:câte|cati)\s+buc(?:ăți|ati)?|(?:numele|nume(?:le)?\s+și\s+prenumele|имя\s+и\s+фамилия)|(?:numărul|numarul)?\s*(?:de\s+)?telefon|(?:adresa|адрес)\b)[^?]*\?\s*$/iu;
const TRANSACTIONAL_REPLY = /^\s*(?:comanda\b.*(?:înregistrat|inregistrat|confirmat)|заказ\b.*(?:оформлен|подтвержд[её]н))[.!\s]*$/iu;
const PURE_CONVERSATIONAL_REPLY = /^\s*(?:cu\s+ce\s+vă\s+pot\s+ajuta|cu\s+ce\s+va\s+pot\s+ajuta|vă\s+pot\s+ajuta\s+cu\s+detalii|va\s+pot\s+ajuta\s+cu\s+detalii|vă\s+răspund\s+pe\s+baza\s+informațiilor\s+aprobate|va\s+raspund\s+pe\s+baza\s+informatiilor\s+aprobate|doriți\s+să\s+vă\s+ajut\s+cu\s+mai\s+multe\s+detalii|doriti\s+sa\s+va\s+ajut\s+cu\s+mai\s+multe\s+detalii|чем\s+могу\s+помочь|могу\s+помочь|отвечаю\s+по\s+утвержд[её]нной\s+информации|могу\s+рассказать\s+подробнее)[?!.\s]*$/iu;
const EVIDENCE_METADATA_LABEL = /(?:sourceId|knowledgeQuotes)/iu;

function evidenceIsRequired(decision: SellerV3Decision, input: SellerV3Input): boolean {
  if (decision.action !== "reply") return false;
  const productSelected =
    decision.understanding.productSku !== null &&
    (input.catalog.some((line) => line.sku === decision.understanding.productSku) ||
      (input.adProduct?.skus.includes(decision.understanding.productSku) ?? false));
  if (decision.understanding.stage === "product_question" && productSelected) return true;
  if (PRODUCT_PROPERTY.test(decision.replyText)) return true;
  const lastClientMessage = [...input.messages].reverse().find((message) => message.role === "client");
  if (lastClientMessage === undefined || !PRODUCT_FACT_QUESTION.test(lastClientMessage.text)) return false;
  if (FIELD_COLLECTION_REPLY.test(decision.replyText)) return false;
  if (TRANSACTIONAL_REPLY.test(decision.replyText)) return false;
  if (PURE_CONVERSATIONAL_REPLY.test(decision.replyText)) return false;
  const priceOnlyRemainder = decision.replyText
    .replace(/\d+(?:[.,]\d+)?\s*(?:lei|mdl|лей)/giu, "")
    .replace(/\d+\s*(?:buc(?:ată|ata|ăți|ati)?|шт)/giu, "")
    .replace(PRICE_ONLY_WORDS, "")
    .replace(/[\s\d+\-–—:;|.,()/]/gu, "");
  return priceOnlyRemainder.length === 0 ? false : true;
}

function validateKnowledgeQuotes(
  decision: SellerV3Decision,
  input: SellerV3Input,
): DecisionValidationIssue[] {
  const { sources, conflictingSourceIds } = buildKnowledgeSourceMap(
    input.playbook,
    input.catalog,
    input.adProduct,
    input.knowledgeSources,
    input.adPage,
  );
  const issues: DecisionValidationIssue[] = [];
  for (const evidence of decision.knowledgeQuotes) {
    const normalizedQuote = normalizeEvidenceWhitespace(evidence.quote);
    if (normalizedQuote.length === 0) {
      issues.push({ code: "knowledge_evidence_invalid", detail: "empty_quote" });
      continue;
    }
    if (conflictingSourceIds.has(evidence.sourceId)) {
      issues.push({ code: "knowledge_evidence_invalid", detail: "source_conflict" });
      continue;
    }
    const sourceText = sources.get(evidence.sourceId);
    if (sourceText === undefined) {
      issues.push({ code: "knowledge_evidence_invalid", detail: "source_not_allowed" });
      continue;
    }
    if (!quoteFoundInSource(normalizeEvidenceWhitespace(sourceText), normalizedQuote)) {
      issues.push({ code: "knowledge_evidence_invalid", detail: "quote_not_found" });
    }
  }
  if (decision.knowledgeQuotes.length === 0 && evidenceIsRequired(decision, input)) {
    issues.push({ code: "knowledge_evidence_invalid", detail: "evidence_required" });
  }
  const sourceIds = new Set([
    ...sources.keys(),
    ...decision.knowledgeQuotes.map((evidence) => evidence.sourceId),
  ]);
  if (
    EVIDENCE_METADATA_LABEL.test(decision.replyText) ||
    [...sourceIds].some((sourceId) => sourceId.length > 0 && decision.replyText.includes(sourceId))
  ) {
    issues.push({ code: "knowledge_evidence_invalid", detail: "evidence_metadata_in_reply_text" });
  }
  return issues;
}

export function sellerV3Request(input: SellerV3Input) {
  return {
    messages: input.messages,
    adSearchHint: input.adSearchHint ?? null,
    commentEntry: input.commentEntry ?? false,
    adPage: input.adPage === undefined
      ? null
      : {
          url: input.adPage.url,
          title: input.adPage.title,
          prices: input.adPage.prices,
          sourceId: input.adPage.sourceId,
        },
    adProduct: input.adProduct === undefined
      ? null
      : {
          productName: input.adProduct.productName,
          skus: input.adProduct.skus,
          shades: input.adProduct.shades,
          offers: input.adProduct.offers,
          extraPrices: input.adProduct.extraPrices ?? [],
          sets: (input.adProduct.bundles ?? []).map((bundle) => ({ total: bundle.total, skus: bundle.lines.map((line) => line.sku) })),
          sourceId: input.adProduct.sourceId,
        },
    mustHandOff: input.mustHandOff ?? null,
    customerProfileName: input.customerProfileName ?? null,
    followUp:
      input.followUpStep === undefined
        ? null
        : {
            step: input.followUpStep,
            instruction:
              "Clientul tace. Scrie revenirea după playbook 28, în limba clientului, despre produsul discutat, fără salut și fără prețuri. Dacă discuția arată comandă încheiată, refuz sau că pagina a revenit deja, alege action none.",
          },
    previousIssues: input.previousIssues ?? [],
  };
}

export const FORBIDDEN = /fung|грибк|kakashow|elaimei|\bchina\b|китай/iu;
export const MEDICAL = /trateaz|vindec|diagnostic|лечит|вылеч|диагноз/iu;

function allowedPrices(input: SellerV3Input, sku: string | null): Set<number> {
  const prices = new Set<number>([SINGLE_UNIT_DELIVERY_FEE_LEI]);
  const offerSets: Array<Array<{ price: number; deliveryIncluded: boolean }>> = [];
  if (input.adProduct !== undefined) offerSets.push(input.adProduct.offers);
  for (const price of input.adProduct?.extraPrices ?? []) prices.add(price);
  for (const bundle of input.adProduct?.bundles ?? []) prices.add(bundle.total);
  for (const price of input.adPage?.prices ?? []) prices.add(price);
  for (const line of input.catalog) {
    if (sku === null || line.sku === sku) offerSets.push(line.offers);
  }
  for (const offers of offerSets) {
    for (const offer of offers) {
      prices.add(offer.price);
      if (!offer.deliveryIncluded) prices.add(offer.price + SINGLE_UNIT_DELIVERY_FEE_LEI);
    }
  }
  return prices;
}

// Verificarea: numai fapte, nu formulări. Orice abatere întoarce modelul la o a doua încercare.
export function validateSellerV3(
  decision: SellerV3Decision,
  input: SellerV3Input,
): DecisionValidationIssue[] {
  const issues: DecisionValidationIssue[] = [];
  const text = decision.replyText;
  if (input.mustHandOff !== undefined && decision.action !== "handoff") {
    issues.push({ code: "required_handoff", detail: input.mustHandOff });
  }
  if (
    decision.action === "none" &&
    hasUnansweredDirectCustomerQuestion(input.messages)
  ) {
    issues.push({
      code: "unanswered_customer_question",
      detail: "answer_before_advancing",
    });
  }
  if (decision.understanding.stage === "order_complete") {
    const provided = new Set(decision.understanding.customerAlreadyGave);
    const nameMustComeFromCustomer = requiresCustomerProvidedFullName(input.messages);
    const profileNameAvailable = (input.customerProfileName?.trim().length ?? 0) > 0;
    const required = [
      ...(nameMustComeFromCustomer || !profileNameAvailable ? ["name"] : []),
      "phone",
      "address",
      "quantity",
    ];
    const missing = required.filter(
      (field) => !provided.has(field as "name" | "phone" | "address" | "quantity"),
    );
    if (decision.understanding.productSku === null) missing.unshift("product");
    if (
      decision.understanding.quantity === null ||
      decision.understanding.quantity <= 0
    ) {
      if (!missing.includes("quantity")) missing.push("quantity");
    }
    if (missing.length > 0) {
      issues.push({
        code: "order_complete_missing_fields",
        detail: missing.join(","),
      });
    }
  }
  issues.push(...validateKnowledgeQuotes(decision, input));
  if (decision.action !== "reply") return issues;
  if (text.trim().length === 0) issues.push({ code: "empty_reply", detail: "replyText" });
  if (FORBIDDEN.test(text)) issues.push({ code: "playbook_forbidden_word", detail: "replyText" });
  if (MEDICAL.test(text)) issues.push({ code: "medical_claim", detail: "replyText" });
  if ((text.match(/\?/g) ?? []).length > 1) issues.push({ code: "too_many_questions", detail: "replyText" });
  for (const line of input.catalog) {
    if (new RegExp(`(^|[^\\p{L}\\p{N}])${line.sku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`, "u").test(text)) {
      issues.push({ code: "internal_sku_exposed", detail: line.sku });
    }
  }
  const sku = decision.understanding.productSku;
  if (sku !== null && !input.catalog.some((line) => line.sku === sku) && !(input.adProduct?.skus.includes(sku) ?? false)) {
    issues.push({ code: "unknown_sku", detail: sku });
  }
  // Fiecare sumă scrisă în text trebuie să existe în foaie (sau în oferta reclamei) pentru produsul ales.
  const allowed = allowedPrices(input, sku);
  const stated = [...text.matchAll(/(\d[\d ]*)\s*(?:lei|mdl|лей)/giu)].map((match) => Number(match[1]!.replace(/\s/g, "")));
  for (const value of [...stated, ...decision.pricesUsed]) {
    if (!allowed.has(value)) issues.push({ code: "unsupported_price", detail: String(value) });
  }
  return issues;
}

function hasUnansweredDirectCustomerQuestion(messages: readonly SellerV3Message[]): boolean {
  let lastPageIndex = -1;
  messages.forEach((message, index) => {
    if (message.role === "pagina") lastPageIndex = index;
  });
  const customerAfterPage = messages
    .slice(lastPageIndex + 1)
    .filter((message) => message.role === "client");
  if (customerAfterPage.length === 0) return false;
  return customerAfterPage.some((message) => {
    const text = message.text.trim();
    if (/[?？؟]/u.test(text)) return true;
    return /^(?:ce|cine|care|c[âî]t|cum|unde|de\s+ce|al\s+cui|ч(?:ей|ья|ьё|ье|ьи)|кто|что|где|как|сколько|почему|како(?:й|е|я|ие))(?=\s|[?.!,]|$)/iu.test(text);
  });
}

export async function decideSellerV3(
  client: SellerV3Client,
  input: SellerV3Input,
): Promise<{ decision: SellerV3Decision; issues: DecisionValidationIssue[]; attempts: number }> {
  let decision = await client.decideV3(input);
  let issues = validateSellerV3(decision, input);
  if (issues.length === 0) return { decision, issues, attempts: 1 };
  const retry = { ...input, previousIssues: issues };
  decision = await client.decideV3(retry);
  issues = validateSellerV3(decision, retry);
  return { decision, issues, attempts: 2 };
}

// Rezultatul v3 în forma pe care o păstrează jobul și panoul.
export function toSellerDecision(
  result: { decision: SellerV3Decision; issues: DecisionValidationIssue[]; attempts: number },
  input: SellerV3Input,
  modelName: string,
  promptVersion: string,
): SellerDecision {
  const { decision, issues, attempts } = result;
  const rejected = issues.length > 0;
  const sku = decision.understanding.productSku;
  const sourceId =
    input.catalog.find((line) => line.sku === sku)?.sourceId ?? input.adProduct?.sourceId ?? input.adPage?.sourceId ?? "seller-v3";
  const factsUsed: ModelFactUsed[] = [
    ...decision.pricesUsed.map((value) => ({
      sourceId: input.adPage?.prices.includes(value) === true ? input.adPage.sourceId : sourceId,
      kind: "price" as const,
      value,
    })),
    ...(sku === null ? [] : [{ sourceId, kind: "sku" as const, value: sku }]),
    ...(issues.some((issue) => issue.code === "knowledge_evidence_invalid")
      ? []
      : decision.knowledgeQuotes.map((evidence) => ({
          sourceId: evidence.sourceId,
          kind: evidence.sourceId === "seller-playbook-v2" ? "policy" as const : "product" as const,
          value: evidence.quote,
        }))),
  ];
  const handoff = rejected || decision.action === "handoff";
  const acceptedOrderComplete =
    !handoff && decision.understanding.stage === "order_complete";
  return {
    action: handoff ? "handoff" : acceptedOrderComplete ? "confirm_order" : "reply",
    language: decision.language,
    replyText: handoff && rejected ? "Transmit conversația unui operator pentru verificare." : decision.replyText,
    factsUsed,
    ...(handoff ? { handoffReason: rejected ? "validator_failed" : (decision.handoffReason ?? "ai_handoff") } : {}),
    tokenUsage: decision.tokenUsage,
    sendable:
      !handoff &&
      !acceptedOrderComplete &&
      decision.action === "reply" &&
      decision.replyText.trim().length > 0,
    validationIssues: issues,
    attempts,
    promptVersion,
    modelName,
    sourceIds: [...new Set([
      sourceId,
      "seller-playbook-v2",
      ...(issues.some((issue) => issue.code === "knowledge_evidence_invalid")
        ? []
        : decision.knowledgeQuotes.map((evidence) => evidence.sourceId)),
    ])],
    validatorResult: rejected ? "rejected" : attempts === 1 ? "accepted" : "accepted_after_regeneration",
  };
}

// Plasa de siguranță rămasă în cod: reclamație/bani înapoi și cererea explicită de om.
export function hardHandoffReason(lastClientText: string): string | undefined {
  if (/reclama[țt]i|banii [îi]napoi|ramburs|despăgub|despagub|жалоб|верните деньги|возврат денег/iu.test(lastClientText)) {
    return "complaint";
  }
  if (/\boperator\b|om real|persoan[ăa] real|живой человек|позовите оператора|\bоператор\b/iu.test(lastClientText)) {
    return "human_request";
  }
  return undefined;
}
