import OpenAI from "openai";
import { OPENAI_TIMEOUT_MS } from "../external/timeouts.js";
import { zodTextFormat } from "openai/helpers/zod";

import {
  buildSellerV4RequestPayload,
  guardSellerV4Decision,
  sellerV4ModelDecisionSchema,
  sellerV4SystemPrompt,
  type SellerV4Client,
  type SellerV4Input,
  type SellerV4ModelDecision,
} from "./sellerV4.js";

export type SellerV4ResponsesRequest = {
  model: string;
  max_output_tokens: number;
  reasoning: { effort: "low" | "medium" | "high" };
  input: Array<
    | { role: "system"; content: string }
    | { role: "user"; content: string | SellerV4UserContent[] }
  >;
  text: { format: ReturnType<typeof zodTextFormat> };
};

export type SellerV4UserContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string };

export type SellerV4ResponsesResult = {
  output_parsed: unknown | null;
  usage?: {
    input_tokens?: number | null;
    output_tokens?: number | null;
    total_tokens?: number | null;
  } | null;
};

export type SellerV4ResponsesClient = {
  responses: {
    parse(request: SellerV4ResponsesRequest): Promise<SellerV4ResponsesResult>;
  };
};

export type OpenAiSellerV4ClientOptions = {
  maxOutputTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  client?: SellerV4ResponsesClient;
  timeoutMs?: number;
  baseURL?: string;
};

export class OpenAiSellerV4Client implements SellerV4Client {
  private readonly client: SellerV4ResponsesClient;
  private readonly maxOutputTokens: number;
  private readonly reasoningEffort: "low" | "medium" | "high";

  constructor(
    apiKey: string,
    private readonly model: string,
    options: OpenAiSellerV4ClientOptions = {},
  ) {
    this.client = options.client ?? new OpenAI({
      apiKey,
      maxRetries: 0,
      timeout: options.timeoutMs ?? OPENAI_TIMEOUT_MS,
      ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    }) as unknown as SellerV4ResponsesClient;
    this.maxOutputTokens = options.maxOutputTokens ?? 1_200;
    this.reasoningEffort = options.reasoningEffort ?? "medium";
  }

  async decideV4(input: SellerV4Input) {
    const userText = JSON.stringify(buildSellerV4RequestPayload(input));
    const userContent: string | SellerV4UserContent[] =
      input.attachmentContext.kind === "image"
        ? [
            { type: "input_text", text: userText },
            { type: "input_image", image_url: input.attachmentContext.imageUrl },
          ]
        : userText;
    const response = await this.client.responses.parse({
      model: this.model,
      max_output_tokens: this.maxOutputTokens,
      reasoning: { effort: this.reasoningEffort },
      input: [
        { role: "system", content: sellerV4SystemPrompt() },
        {
          role: "user",
          content: userContent,
        },
      ],
      text: {
        format: zodTextFormat(sellerV4ModelDecisionSchema, "seller_v4_decision"),
      },
    });

    if (response.output_parsed === null) {
      throw new Error("openai_structured_output_missing");
    }
    const parsed: SellerV4ModelDecision = sellerV4ModelDecisionSchema.parse(
      response.output_parsed,
    );
    const decision = {
      ...parsed,
      tokenUsage: {
        inputTokens: response.usage?.input_tokens ?? 0,
        outputTokens: response.usage?.output_tokens ?? 0,
        totalTokens: response.usage?.total_tokens ?? 0,
      },
    };
    return guardSellerV4Decision(input, decision);
  }
}
