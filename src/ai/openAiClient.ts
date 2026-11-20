import OpenAI from "openai";
import { OPENAI_TIMEOUT_MS } from "../external/timeouts.js";
import { zodTextFormat } from "openai/helpers/zod";

import { getCatalogProduct, searchCatalog } from "./catalogTools.js";
import type { SellerContext } from "./contextBuilder.js";
import { evaluateSafety } from "./safetyRules.js";
import {
  sellerV3DecisionSchema,
  sellerV3AgentKnowledge,
  sellerV3Request,
  sellerV3SystemPrompt,
  type CatalogLine,
  type SellerV3Client,
  type SellerV3Decision,
  type SellerV3Input,
} from "./sellerV3.js";
import {
  modelDecisionBodySchema,
  type AiModelClient,
  type ModelDecision,
} from "./types.js";

// FAQ-10 in policies.json: one unit pays 40 lei delivery, bundles ship free unless the offer says otherwise.
export const SINGLE_UNIT_DELIVERY_FEE_LEI = 40;

export function sellerSystemPrompt(promptVersion: string): string {
  return (
    `Skin Look seller policy ${promptVersion}. Return only the structured decision. ` +
    "The rule with sourceId seller-playbook-v2 is the owner's approved playbook: follow it exactly, including its fixed phrases and the customer's language; it overrides your own style and any other text except requiredDecision. " +
    "Follow requiredDecision exactly, including action and missingOrderField. " +
    "Use action handoff only when requiredDecision.action is handoff or playbook rules 4, 6, 26 or 27 apply; delivery, payment and origin questions are answered with action reply from playbook rules 23 and 24. " +
    "Follow responseRequirements exactly: every stated price must include the currency, and customerName collection must explicitly request both name and surname. " +
    "Do not choose between multiple allowed SKUs without an explicit customer-provided shade or variant; ask for productSku when it is missing. Never expose internal SKU codes to the customer; use only the public labels from allowedVariants. State prices only from selectedOffer, availableOffers or priceList. " +
    "When requiredDecision.action is reply and the customer asks about the product, its price or the offers, and priceList is not empty, answer in this exact shape, one item per line, without markdown: " +
    "one sentence naming the product and what it does, taken only from productDescription; " +
    "the line 'Prețul este:'; " +
    "one line per priceList entry in ascending quantity, '<quantity> buc – <price> lei' followed by ' + livrare <deliveryFee> lei' when deliveryIncluded is false or ' + LIVRARE GRATUITĂ' when it is true; " +
    "the final line 'Doriți să plasați comanda sau mai aveți nevoie de detalii?'. " +
    "In Russian use 'Цена:', '<quantity> шт – <price> лей', ' + доставка <deliveryFee> лей', ' + БЕСПЛАТНАЯ ДОСТАВКА' and 'Хотите оформить заказ или нужны дополнительные детали?'. " +
    "Never leave out a priceList entry. Report every stated price, including the delivery fee, in factsUsed. " +
    "Apply this price shape only when no assistant message in messages already listed the prices; if the prices were already given, follow playbook rules 12–17 and do not repeat any price. " +
    "When requiredDecision asks for missingOrderField quantity: if no assistant message already listed the prices, give the price list in the shape above but end with 'Câte bucăți doriți?' ('Сколько штук вам нужно?') instead of the final line; otherwise ask only 'Câte bucăți doriți?'. " +
    "Use only supplied source IDs and facts. Ask at most one question. Never invent prices, products, effects, discounts, delivery rules, or order status. " +
    "Use null for optional fields that do not apply."
  );
}

export function buildOpenAiSellerInput(context: SellerContext) {
  return {
    requiredDecision: evaluateSafety(context.facts),
    responseRequirements: {
      priceCurrency: "MDL/lei",
      customerFullNamePrompt:
        context.facts.language === "RU" ? "имя и фамилия" : "nume și prenume",
    },
    language: context.facts.language,
    messages: context.facts.messages,
    knownOrder: context.facts.knownOrder,
    missingOrderFields: context.facts.missingOrderFields,
    selectedOffer: context.selectedOffer,
    availableOffers: context.availableOffers ?? [],
    priceList: (context.priceList ?? []).map((offer) => ({
      quantity: offer.quantity,
      price: offer.price,
      deliveryIncluded: offer.deliveryIncluded,
      deliveryFee: offer.deliveryIncluded ? 0 : SINGLE_UNIT_DELIVERY_FEE_LEI,
    })),
    productDescription: context.productDescription ?? null,
    rules: context.rules,
    priorOrders: context.priorOrders,
    allowedSkus: context.allowedSkus,
    allowedVariants: Object.entries(context.variantLabels ?? {}).map(
      ([sku, label]) => ({ sku, label }),
    ),
    allowedSourceIds: context.sourceIds,
  };
}

export class OpenAiResponsesClient implements AiModelClient {
  private readonly client: OpenAI;

  constructor(
    apiKey: string,
    private readonly model: string,
    private readonly promptVersion: string,
    private readonly maxOutputTokens = 500,
    private readonly reasoningEffort: "low" | "medium" | "high" = "low",
  ) {
    this.client = new OpenAI({ apiKey, maxRetries: 0, timeout: OPENAI_TIMEOUT_MS });
  }

  async decide(context: SellerContext): Promise<ModelDecision> {
    const response = await this.client.responses.parse({
      model: this.model,
      max_output_tokens: this.maxOutputTokens,
      reasoning: { effort: this.reasoningEffort },
      input: [
        {
          role: "system",
          content: sellerSystemPrompt(this.promptVersion),
        },
        {
          role: "user",
          content: JSON.stringify(buildOpenAiSellerInput(context)),
        },
      ],
      text: {
        format: zodTextFormat(modelDecisionBodySchema, "seller_decision"),
      },
    });
    const parsed = response.output_parsed;
    if (parsed === null) throw new Error("openai_structured_output_missing");
    const usage = response.usage;
    const decision: ModelDecision = {
      action: parsed.action,
      language: parsed.language,
      replyText: parsed.replyText,
      factsUsed: parsed.factsUsed,
      tokenUsage: {
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        totalTokens: usage?.total_tokens ?? 0,
      },
    };
    if (parsed.missingOrderField !== null) {
      decision.missingOrderField = parsed.missingOrderField;
    }
    if (parsed.upsellSku !== null) decision.upsellSku = parsed.upsellSku;
    if (parsed.handoffReason !== null) {
      decision.handoffReason = parsed.handoffReason;
    }
    return decision;
  }
}

// Vânzătorul v3: modelul primește playbookul și catalogul într-un mesaj fix (refolosit din cache),
// apoi discuția completă, și întoarce înțelegerea lui plus răspunsul.
export class OpenAiSellerV3Client implements SellerV3Client {
  private readonly client: OpenAI;
  private readonly catalog: readonly CatalogLine[];

  constructor(
    apiKey: string,
    private readonly model: string,
    knowledge: { playbook: string; catalog: readonly CatalogLine[] },
    private readonly maxOutputTokens = 2_000,
    private readonly reasoningEffort: "low" | "medium" | "high" = "medium",
  ) {
    this.client = new OpenAI({ apiKey, maxRetries: 0, timeout: OPENAI_TIMEOUT_MS });
    this.catalog = knowledge.catalog;
  }

  async decideV3(input: SellerV3Input): Promise<SellerV3Decision> {
    const tools = [
      {
        type: "function" as const,
        name: "search_catalog",
        description: "Caută produse Skin Look după denumirea sau descrierea folosită de client. Folosește-l pentru orice discuție despre un produs.",
        strict: true,
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "Denumirea sau nevoia exprimată de client" } },
          required: ["query"],
          additionalProperties: false,
        },
      },
      {
        type: "function" as const,
        name: "get_product",
        description: "Returnează descrierea confirmată și toate ofertele exacte pentru un SKU găsit cu search_catalog.",
        strict: true,
        parameters: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
          additionalProperties: false,
        },
      },
    ];
    const common = {
      model: this.model,
      max_output_tokens: this.maxOutputTokens,
      reasoning: { effort: this.reasoningEffort },
      tools,
      text: { format: zodTextFormat(sellerV3DecisionSchema, "seller_v3_decision") },
    } as const;
    let response = await this.client.responses.parse({
      ...common,
      input: [
        { role: "system", content: sellerV3SystemPrompt() },
        {
          role: "developer",
          content: sellerV3AgentKnowledge(input.playbook, input.adProduct, input.adPage),
        },
        { role: "user", content: JSON.stringify(sellerV3Request(input)) },
      ],
    });
    let inputTokens = response.usage?.input_tokens ?? 0;
    let outputTokens = response.usage?.output_tokens ?? 0;
    let totalTokens = response.usage?.total_tokens ?? 0;

    for (let round = 0; round < 4; round += 1) {
      const calls = response.output.filter((item) => item.type === "function_call");
      if (calls.length === 0) break;
      const outputs = calls.map((call) => {
        let output: unknown;
        try {
          const args = JSON.parse(call.arguments) as Record<string, unknown>;
          if (call.name === "search_catalog") {
            const query = typeof args.query === "string" ? args.query : "";
            output = { results: searchCatalog(this.catalog, query) };
          } else if (call.name === "get_product") {
            const sku = typeof args.sku === "string" ? args.sku : "";
            const product = getCatalogProduct(this.catalog, sku);
            output = product === undefined
              ? { found: false, sku }
              : {
                  found: true,
                  product: {
                    sku: product.sku,
                    title: product.title,
                    description: product.description ?? "",
                    descriptionSourceId: product.descriptionSourceId ?? product.sourceId,
                    offers: product.offers,
                    priceSourceId: product.sourceId,
                  },
                };
          } else {
            output = { error: "unknown_tool" };
          }
        } catch {
          output = { error: "invalid_arguments" };
        }
        return { type: "function_call_output" as const, call_id: call.call_id, output: JSON.stringify(output) };
      });
      response = await this.client.responses.parse({
        ...common,
        previous_response_id: response.id,
        input: outputs,
      });
      inputTokens += response.usage?.input_tokens ?? 0;
      outputTokens += response.usage?.output_tokens ?? 0;
      totalTokens += response.usage?.total_tokens ?? 0;
    }
    const parsed = response.output_parsed;
    if (parsed === null) throw new Error("openai_structured_output_missing");
    return {
      ...parsed,
      tokenUsage: {
        inputTokens,
        outputTokens,
        totalTokens,
      },
    };
  }
}
