export const SELLER_V3_STAGE_VALUES = [
  "first_question",
  "prices_already_given",
  "choosing_quantity",
  "collecting_order_data",
  "order_complete",
  "refused",
  "postponed",
  "thanks_or_vague",
  "product_question",
  "general_question",
  "complaint_or_problem",
  "unclear",
] as const;

export type SellerV3Stage = (typeof SELLER_V3_STAGE_VALUES)[number];
type TerminalSellerV3Stage = Extract<SellerV3Stage, "order_complete" | "refused">;

const FOLLOW_UP_ELIGIBLE_STAGES: ReadonlySet<SellerV3Stage> = new Set([
  "first_question",
  "prices_already_given",
  "choosing_quantity",
  "collecting_order_data",
  "postponed",
  "thanks_or_vague",
  "product_question",
  "general_question",
]);

const TERMINAL_STAGES: ReadonlySet<SellerV3Stage> = new Set([
  "order_complete",
  "refused",
]);

const ACKNOWLEDGEMENT_WORDS: ReadonlySet<string> = new Set([
  "ok",
  "okay",
  "okey",
  "bine",
  "da",
  "nu",
  "mersi",
  "merci",
  "multumesc",
  "mult",
  "am",
  "inteles",
  "priceput",
  "in",
  "regula",
  "понял",
  "поняла",
  "понятно",
  "хорошо",
  "спасибо",
  "благодарю",
  "да",
  "нет",
  "ок",
  "окей",
  "ясно",
  "принял",
  "приняла",
]);

const ACKNOWLEDGEMENT_PHRASES: ReadonlySet<string> = new Set([
  "multumesc frumos",
  "благодарю вас",
  "спасибо большое",
  "большое спасибо",
]);

export function isFollowUpEligibleStage(stage: SellerV3Stage): boolean {
  return FOLLOW_UP_ELIGIBLE_STAGES.has(stage);
}

export function isTerminalSalesStage(
  stage: SellerV3Stage | null,
): stage is TerminalSellerV3Stage {
  return stage !== null && TERMINAL_STAGES.has(stage);
}

function normalizeInboundText(text: string): string {
  return text
    .normalize("NFC")
    .toLowerCase()
    .replace(/[ăâ]/gu, "a")
    .replace(/î/gu, "i")
    .replace(/[șş]/gu, "s")
    .replace(/[țţ]/gu, "t")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isSimpleAcknowledgement(normalizedText: string): boolean {
  if (normalizedText.length === 0) return false;
  if (ACKNOWLEDGEMENT_PHRASES.has(normalizedText)) return true;
  return normalizedText.split(" ").every((word) => ACKNOWLEDGEMENT_WORDS.has(word));
}

export function isNewSalesRequest(
  previousStage: SellerV3Stage | null,
  inboundText: string,
): boolean {
  if (previousStage === null || !TERMINAL_STAGES.has(previousStage)) return false;

  const normalizedText = normalizeInboundText(inboundText);
  if (isSimpleAcknowledgement(normalizedText)) return false;
  if (normalizedText.length === 0) return /[?？؟]/u.test(inboundText);

  // Without catalog keywords, any non-acknowledgement statement after a terminal
  // stage is a substantive new product or request signal.
  return true;
}

export function isNewOrderCompletion(
  previousStage: SellerV3Stage | null,
  acceptedStage: SellerV3Stage | undefined,
  inboundText: string,
): boolean {
  if (acceptedStage !== "order_complete") return false;
  if (!isTerminalSalesStage(previousStage)) return true;

  const normalizedText = normalizeInboundText(inboundText);
  // A repeated terminal classification is not enough to create another order.
  // Reject explicit politeness and negation before looking for positive intent.
  if (
    /(?:^|\s)(?:multumesc|mersi|merci|спасибо|благодар\p{L}*)(?=$|\s)/u.test(normalizedText) ||
    /(?:^|\s)(?:nu|nici|fara|не|нет)(?=$|\s)/u.test(normalizedText)
  ) {
    return false;
  }
  const explicitOrderCommand =
    /(?:^|[^\p{L}\p{N}])(?:vreau\s+sa\s+(?:comand|cumpar)|as\s+vrea\s+sa\s+(?:comand|cumpar)|comand(?:\s+din\s+nou)?|хочу\s+(?:заказать|купить)|закажу|заказывать|заказать(?:\s+еще\s+раз)?)(?=$|[^\p{L}\p{N}])/u;
  const romanianProductRequest =
    /(?:^|[^\p{L}\p{N}])(?:(?:mai|inca)\s+)?vreau\s+(?:(?:o|un|una|inca|mai|\d+)\s+)*(?!sa(?=$|[^\p{L}\p{N}])|ajutor\p{L}*(?=$|[^\p{L}\p{N}])|multumesc\p{L}*(?=$|[^\p{L}\p{N}])|informati\p{L}*(?=$|[^\p{L}\p{N}])|ved\p{L}*(?=$|[^\p{L}\p{N}])|astept\p{L}*(?=$|[^\p{L}\p{N}]))[\p{L}\p{N}][\p{L}\p{N}-]*(?=$|[^\p{L}\p{N}])/u;
  const romanianAdditionalItemRequest =
    /(?:^|[^\p{L}\p{N}])(?:inca|din\s+nou)\s+(?:(?:o|un|una|doi|doua|trei|patru|\d+)\s+)?(?!(?:sa|ajutor\p{L}*|multumesc\p{L}*|multe|ved\p{L}*|vad|stiu|putin|mult|mai|astept\p{L}*|cred\p{L}*|revin\p{L}*|vorb\p{L}*)(?=$|[^\p{L}\p{N}]))[\p{L}\p{N}][\p{L}\p{N}-]*(?=$|[^\p{L}\p{N}])/u;
  const russianProductRequest =
    /(?:^|[^\p{L}\p{N}])(?:еще\s+)?(?:хочу|мне\s+нужен|мне\s+нужна|мне\s+нужно|нужен|нужна|нужно|нужны)\s+(?!(?:узна\p{L}*|спрос\p{L}*|поговор\p{L}*|помощ\p{L}*|спасибо|подум\p{L}*|посмотр\p{L}*)(?=$|[^\p{L}\p{N}]))[\p{L}\p{N}-]+(?=$|[^\p{L}\p{N}])/u;
  const russianAdditionalItemRequest =
    /(?:^|[^\p{L}\p{N}])еще\s+(?:(?:один|одну|одно|два|две|три|четыре|\d+)\s+)?(?!(?:раз|спасибо|помощ\p{L}*|время|потом|позже|подум\p{L}*|посмотр\p{L}*|узна\p{L}*|спрос\p{L}*|поговор\p{L}*|нужн\p{L}*|надо)(?=$|[^\p{L}\p{N}]))[\p{L}\p{N}-]+(?=$|[^\p{L}\p{N}])/u;

  return explicitOrderCommand.test(normalizedText) ||
    romanianProductRequest.test(normalizedText) ||
    romanianAdditionalItemRequest.test(normalizedText) ||
    russianProductRequest.test(normalizedText) ||
    russianAdditionalItemRequest.test(normalizedText);
}
