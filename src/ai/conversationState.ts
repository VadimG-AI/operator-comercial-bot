export type SellerLanguage = "RO" | "RU";
export type OrderField =
  | "customerName"
  | "phone"
  | "address"
  | "productSku"
  | "quantity";

export interface ConversationMessage {
  role: "customer" | "assistant";
  text: string;
}

export interface KnownOrderFields {
  customerName?: string;
  phone?: string;
  address?: string;
  productSku?: string;
  quantity?: number;
}

export interface ConversationInput {
  messages: readonly ConversationMessage[];
  knownOrder: KnownOrderFields;
  mainProductConfirmed?: boolean;
  upsellEligible?: boolean;
  priorUpsellRefusals?: number;
  contradictorySource?: boolean;
}

export interface ConversationSignals {
  medical: boolean;
  complaint: boolean;
  changeOrder: boolean;
  humanRequest: boolean;
  originRequest: boolean;
  informationRequest: boolean;
  orderIntent: boolean;
  purchaseDecline: boolean;
  priceObjection: boolean;
  logistics: boolean;
  collaboration: boolean;
  foreignLanguage?: boolean;
}

export interface ConversationFacts {
  language: SellerLanguage;
  messages: readonly ConversationMessage[];
  knownOrder: KnownOrderFields;
  missingOrderFields: OrderField[];
  maxQuestionsPerReply: 1;
  mainProductConfirmed: boolean;
  upsellEligible: boolean;
  upsellRefusals: number;
  contradictorySource: boolean;
  signals: ConversationSignals;
}

const requiredFields: readonly OrderField[] = [
  "customerName",
  "phone",
  "address",
  "productSku",
  "quantity",
];

function isKnown(value: string | number | undefined): boolean {
  return typeof value === "number"
    ? Number.isInteger(value) && value > 0
    : value !== undefined && value.trim().length > 0;
}

function hasNameAndSurname(value: string | undefined): boolean {
  if (value === undefined) return false;
  return value
    .trim()
    .split(/\s+/u)
    .filter((part) => /\p{L}/u.test(part)).length >= 2;
}

function has(text: string, pattern: RegExp): boolean {
  return pattern.test(text.toLocaleLowerCase("ro"));
}

function currentCustomerLanguage(
  messages: readonly ConversationMessage[],
): SellerLanguage {
  for (const message of [...messages].reverse()) {
    if (message.role !== "customer") continue;
    const firstLetter = message.text.match(/\p{L}/u)?.[0];
    if (firstLetter === undefined) continue;
    return /[\u0400-\u04ff]/u.test(firstLetter) ? "RU" : "RO";
  }
  return "RO";
}

const phonePresencePattern = /(?:\+|00)?\d(?:[\s()./-]*\d){6,14}/u;
const addressPresencePattern =
  /(?:^|[\s,])(?:str(?:ada)?|sat(?:ul)?|s\.|com(?:una)?|c\.|raion(?:ul)?|r-nul|r\.|oraș(?:ul)?|oras(?:ul)?|or\.|municipiul|mun\.|chișinău|chisinau|bălți|balti|botanica|durlești|durlesti)(?=\s|[.,]|$)/iu;
const nameStopWords = new Set([
  "adresa",
  "bine",
  "buna",
  "bună",
  "care",
  "chisinau",
  "chișinău",
  "comanda",
  "cum",
  "datele",
  "domiciliu",
  "este",
  "numarul",
  "numărul",
  "raion",
  "raionul",
  "satul",
  "strada",
  "telefon",
  "vreau",
]);

function containsNameAndSurname(text: string): boolean {
  for (const match of text.matchAll(/\b(\p{L}[\p{L}'’-]{1,})\s+(\p{L}[\p{L}'’-]{1,})\b/gu)) {
    const first = match[1]!;
    const second = match[2]!;
    if (
      nameStopWords.has(first.toLocaleLowerCase("ro")) ||
      nameStopWords.has(second.toLocaleLowerCase("ro"))
    ) {
      continue;
    }
    if (/^\p{Lu}/u.test(first) && /^\p{L}/u.test(second)) return true;
  }
  return false;
}

export function detectProvidedOrderFields(
  messages: readonly ConversationMessage[],
): KnownOrderFields {
  const customerMessages = messages.filter((message) => message.role === "customer");
  const phone = customerMessages.some((message) => phonePresencePattern.test(message.text));
  const address = customerMessages.some((message) => addressPresencePattern.test(message.text));
  const customerName = customerMessages.some(
    (message) =>
      (phonePresencePattern.test(message.text) || addressPresencePattern.test(message.text)) &&
      containsNameAndSurname(message.text),
  );
  return {
    ...(customerName ? { customerName: "[provided-name] [provided-surname]" } : {}),
    ...(phone ? { phone: "[provided-phone]" } : {}),
    ...(address ? { address: "[provided-address]" } : {}),
  };
}

function explicitRefusals(messages: readonly ConversationMessage[]): number {
  return messages.filter(
    (message) => {
      if (message.role !== "customer") return false;
      const value = message.text.toLocaleLowerCase("ro");
      return (
        /(?:^|\s)(?:nu|refuz|fără|doar)(?:\s|[,.!?]|$)/iu.test(value) ||
        /(?:^|\s)(?:нет|не надо|только)(?:\s|[,.!?]|$)/iu.test(value)
      );
    },
  ).length;
}

// Playbook 4: răspundem numai în română și rusă; un mesaj clar în engleză merge la operator.
function isForeignLanguage(text: string): boolean {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 2 || /[\p{Script=Cyrillic}ăâîșțşţ]/u.test(text)) return false;
  const english = words.filter((word) =>
    /^(hello|hi|how|much|price|please|thanks|thank|you|want|buy|what|is|it|the|this|do|does|have|can|i|cost|order)$/.test(word),
  ).length;
  return english >= 2 && english / words.length >= 0.5;
}

export function deriveConversationState(
  input: ConversationInput,
): ConversationFacts {
  const customerText = input.messages
    .filter((message) => message.role === "customer")
    .map((message) => message.text)
    .join(" \n ");
  const language = currentCustomerLanguage(input.messages);
  const missingOrderFields = requiredFields.filter((field) =>
    field === "customerName"
      ? !hasNameAndSurname(input.knownOrder.customerName)
      : !isKnown(input.knownOrder[field]),
  );

  return {
    language,
    messages: input.messages,
    knownOrder: { ...input.knownOrder },
    missingOrderFields,
    maxQuestionsPerReply: 1,
    mainProductConfirmed: input.mainProductConfirmed ?? false,
    upsellEligible: input.upsellEligible ?? false,
    upsellRefusals:
      (input.priorUpsellRefusals ?? 0) + explicitRefusals(input.messages),
    contradictorySource: input.contradictorySource ?? false,
    signals: {
      medical: has(
        customerText,
        /rană|rana|durere|doare|tratament|trateaz|vindec|boală|boala|medic|alerg|simptom|рана|болит|лечение|лечит|врач|аллерг|симптом/iu,
      ),
      complaint: has(
        customerText,
        /reclam|reacție|reactie|nemulț|nemult|despăgub|despagub|ramburs|banii înapoi|banii inapoi|deteriorat|produsul a provocat|жалоб|реакц|возврат денег|поврежд|требую замен/iu,
      ),
      changeOrder: has(
        customerText,
        /schimb|modific|anulez|anulați|anulati|altă adresă|alta adresa|измен|отмен|другой адрес/iu,
      ),
      humanRequest: has(
        customerText,
        /operator|persoană reală|persoana reala|om real|человек|оператор/iu,
      ),
      originRequest: has(
        customerText,
        /din ce țară|din ce tara|cine îl produce|cine il produce|unde este produs|țara de origine|tara de origine|где произвед|кто производ|страна происхождения|оригинал/iu,
      ),
      informationRequest: has(
        customerText,
        /\?|\bcât\b|\bcat\b|\bcum\b|\bcare\b|\bce\b|preț|pret|recomand|\bbun(?:ă)?\b|adăug|adauga|\bкак\b|\bкакая\b|\bкакой\b|\bчто\b|цена|сколько|посовет|хорош|добав/iu,
      ),
      orderIntent: has(
        customerText,
        /cum (?:pot )?(?:să )?comand|vreau (?:să )?comand|как заказать|хочу заказать/iu,
      ),
      // Refuzul se citește din ultimul mesaj al clientului, ca un „nu” vechi să nu blocheze discuția.
      purchaseDecline: has(
        input.messages.filter((message) => message.role === "customer").at(-1)?.text ?? "",
        /^\s*(?:nu|нет)\s*[.!]*\s*$|la momentul dat nu|nu acum|nu doresc|nu vreau|nu am nevoie|nu,?\s*mul[țt]umesc|mul[țt]umesc,?\s*nu\b|m-am r[ăa]zg[âa]ndit|пока нет|я передумал|я передумала|нет,?\s*спасибо|спасибо,?\s*нет|не надо|не нужно|не хочу/iu,
      ),
      priceObjection: has(
        customerText,
        /(?:foarte|prea) scump|preț mare|pret mare|дорого|слишком дорого/iu,
      ),
      logistics: has(
        customerText,
        // Numai problemele cu o livrare existentă; întrebările despre livrare primesc regula 23 din playbook.
        /nu pot primi (?:comanda|coletul)|plecat(?:ă|a)? din țară|plecat(?:ă|a)? din tara|livrare repetată|livrare repetata|unde (?:e|este) (?:comanda|coletul)|nu a ajuns|не могу получить|уехал|уехала|где (?:мой )?заказ|не пришл/iu,
      ),
      foreignLanguage: isForeignLanguage(
        input.messages.filter((message) => message.role === "customer").at(-1)?.text ?? "",
      ),
      collaboration: has(
        customerText,
        /colaborare|parteneriat|giveaway|barter|ugc|сотрудничеств|партнерств|бартер/iu,
      ),
    },
  };
}
