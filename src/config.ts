import { z } from "zod";

const booleanFromEnv = z
  .enum(["true", "false"])
  .default("false")
  .transform((value) => value === "true");

const optionalFilePathFromEnv = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0
      ? undefined
      : value,
  z.string().trim().min(1).optional(),
);

const optionalInstagramStringFromEnv = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0
      ? undefined
      : value,
  z.string().trim().min(1).optional(),
);

// ID-ul foii CRM în care scrie formularul „Comandă nouă” (B05 pas 3): o valoare goală înseamnă „nesetat”.
const optionalCrmSheetIdFromEnv = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0
      ? undefined
      : value,
  z.string().trim().min(1).optional(),
);

const instagramGraphVersionFromEnv = z.preprocess(
  (value) =>
    typeof value === "string" && value.trim().length === 0
      ? undefined
      : value,
  z.string().regex(/^v\d+\.\d+$/).default("v26.0"),
);

const configSchema = z.object({
  APP_MODE: z
    .enum(["development", "staging", "production"])
    .default("development"),
  ENVIRONMENT_ID: z.string().min(1).default("development"),
  INITIAL_BOOT: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3_000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  SELLER_ENGINE: z.enum(["v3", "v4"]).default("v3"),
  SEND_MODE: z.enum(["off", "shadow", "approval", "live"]).default("off"),
  OPENAI_API_KEY: z.string().min(1).optional(),
  SENDPULSE_API_KEY_FILE: optionalFilePathFromEnv,
  AI_MODEL: z.string().min(1).default("gpt-6-luna"),
  AI_PROMPT_VERSION: z.string().min(1).default("seller-v1-shadow"),
  AI_RASPUNDE: booleanFromEnv,
  AI_INREGISTREAZA_COMENZI: booleanFromEnv,
  DISPLAY_TIMEZONE: z.string().min(1).default("Europe/Chisinau"),
  SESSION_SECRET: z.string().optional(),
  SESSION_SALT: z.string().length(16).optional(),
  OWNER_USERNAME: z.string().min(1).optional(),
  OWNER_PASSWORD_HASH: z.string().min(1).optional(),
  PROVIDER_BOT_ID: z.string().min(1).optional(),
  GOOGLE_SHEET_ID: z.string().min(1).optional(),
  GOOGLE_SHEET_NAME: z.string().trim().min(1).default("Precomenzi noi"),
  GOOGLE_SERVICE_ACCOUNT_FILE: optionalFilePathFromEnv,
  CRM_SKIN_SHEET_ID: optionalCrmSheetIdFromEnv,
  CRM_ONLINE_SHEET_ID: optionalCrmSheetIdFromEnv,
  WEBHOOK_TOKEN: z.string().min(1).optional(),
  META_APP_ID: z.string().min(1).optional(),
  META_PAGE_ID: z.string().min(1).optional(),
  META_VERIFY_TOKEN: z.string().min(1).optional(),
  META_APP_SECRET_FILE: optionalFilePathFromEnv,
  META_PAGE_ACCESS_TOKEN_FILE: optionalFilePathFromEnv,
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.\d+$/).default("v26.0"),
  INSTAGRAM_APP_ID: optionalInstagramStringFromEnv,
  INSTAGRAM_PAGE_ID: optionalInstagramStringFromEnv,
  INSTAGRAM_BUSINESS_ID: optionalInstagramStringFromEnv,
  INSTAGRAM_VERIFY_TOKEN: optionalInstagramStringFromEnv,
  INSTAGRAM_APP_SECRET_FILE: optionalFilePathFromEnv,
  INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: optionalFilePathFromEnv,
  INSTAGRAM_GRAPH_VERSION: instagramGraphVersionFromEnv,
});

export type AppMode = "development" | "staging" | "production";

export type AppConfig = {
  mode: AppMode;
  environmentId: string;
  initialBoot: boolean;
  port: number;
  databaseUrl: string;
  sellerEngine: "v3" | "v4";
  sendMode: "off" | "shadow" | "approval" | "live";
  openAiApiKey?: string;
  sendPulseApiKeyFile?: string;
  aiModel: string;
  aiPromptVersion: string;
  aiResponds: boolean;
  aiRegistersOrders: boolean;
  displayTimezone: string;
  sessionSecret?: string;
  sessionSalt?: string;
  ownerUsername?: string;
  ownerPasswordHash?: string;
  providerBotIds?: string[];
  googleSheetId?: string;
  googleSheetName: string;
  googleServiceAccountFile?: string;
  /** Foaia CRM Skin Look (`Precomenzi`): fără ea formularul „Comandă nouă” refuză salvarea pe pagina Skin Look. */
  crmSkinSheetId?: string;
  /** Foaia CRM Online (`Precomenzi`): fără ea formularul „Comandă nouă” refuză salvarea pe pagina Online. */
  crmOnlineSheetId?: string;
  webhookToken?: string;
  meta?: {
    appId: string;
    pageId: string;
    verifyToken: string;
    appSecretFile: string;
    pageAccessTokenFile: string;
    graphVersion: string;
  };
  instagram?: {
    appId: string;
    pageId: string;
    businessId: string;
    verifyToken: string;
    appSecretFile: string;
    pageAccessTokenFile: string;
    graphVersion: string;
  };
};

// Legătura Meta directă pornește numai cu toate valorile, ca să nu existe o rută pe jumătate configurată.
function metaConfig(parsed: z.infer<typeof configSchema>): Pick<AppConfig, "meta"> {
  const values = [
    parsed.META_APP_ID,
    parsed.META_PAGE_ID,
    parsed.META_VERIFY_TOKEN,
    parsed.META_APP_SECRET_FILE,
    parsed.META_PAGE_ACCESS_TOKEN_FILE,
  ];
  if (values.every((value) => value === undefined)) {
    return {};
  }
  if (values.some((value) => value === undefined)) {
    throw new Error("Meta configuration is incomplete");
  }
  return {
    meta: {
      appId: parsed.META_APP_ID!,
      pageId: parsed.META_PAGE_ID!,
      verifyToken: parsed.META_VERIFY_TOKEN!,
      appSecretFile: parsed.META_APP_SECRET_FILE!,
      pageAccessTokenFile: parsed.META_PAGE_ACCESS_TOKEN_FILE!,
      graphVersion: parsed.META_GRAPH_VERSION,
    },
  };
}

function instagramConfig(
  parsed: z.infer<typeof configSchema>,
): Pick<AppConfig, "instagram"> {
  const values = [
    parsed.INSTAGRAM_APP_ID,
    parsed.INSTAGRAM_PAGE_ID,
    parsed.INSTAGRAM_BUSINESS_ID,
    parsed.INSTAGRAM_VERIFY_TOKEN,
    parsed.INSTAGRAM_APP_SECRET_FILE,
    parsed.INSTAGRAM_PAGE_ACCESS_TOKEN_FILE,
  ];
  if (values.every((value) => value === undefined)) {
    return {};
  }
  if (values.some((value) => value === undefined)) {
    throw new Error("Instagram configuration is incomplete");
  }
  return {
    instagram: {
      appId: parsed.INSTAGRAM_APP_ID!,
      pageId: parsed.INSTAGRAM_PAGE_ID!,
      businessId: parsed.INSTAGRAM_BUSINESS_ID!,
      verifyToken: parsed.INSTAGRAM_VERIFY_TOKEN!,
      appSecretFile: parsed.INSTAGRAM_APP_SECRET_FILE!,
      pageAccessTokenFile: parsed.INSTAGRAM_PAGE_ACCESS_TOKEN_FILE!,
      graphVersion: parsed.INSTAGRAM_GRAPH_VERSION,
    },
  };
}

export function usesSecureDashboardCookie(mode: AppMode): boolean {
  return mode !== "development";
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  if (env.APP_MODE === "production") {
    const placeholder = Object.values(env).find(
      (value) => typeof value === "string" && value.includes("CHANGE_ME"),
    );
    if (placeholder !== undefined) {
      throw new Error("Production configuration contains a CHANGE_ME placeholder");
    }
  }

  const parsed = configSchema.parse(env);

  return {
    mode: parsed.APP_MODE,
    environmentId: parsed.ENVIRONMENT_ID,
    initialBoot: parsed.INITIAL_BOOT,
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    sellerEngine: parsed.SELLER_ENGINE,
    sendMode: parsed.SEND_MODE,
    ...(parsed.OPENAI_API_KEY === undefined
      ? {}
      : { openAiApiKey: parsed.OPENAI_API_KEY }),
    ...(parsed.SENDPULSE_API_KEY_FILE === undefined
      ? {}
      : { sendPulseApiKeyFile: parsed.SENDPULSE_API_KEY_FILE }),
    aiModel: parsed.AI_MODEL,
    aiPromptVersion: parsed.AI_PROMPT_VERSION,
    aiResponds: parsed.AI_RASPUNDE,
    aiRegistersOrders: parsed.AI_INREGISTREAZA_COMENZI,
    displayTimezone: parsed.DISPLAY_TIMEZONE,
    ...(parsed.SESSION_SECRET === undefined
      ? {}
      : { sessionSecret: parsed.SESSION_SECRET }),
    ...(parsed.SESSION_SALT === undefined ? {} : { sessionSalt: parsed.SESSION_SALT }),
    ...(parsed.OWNER_USERNAME === undefined ? {} : { ownerUsername: parsed.OWNER_USERNAME }),
    ...(parsed.OWNER_PASSWORD_HASH === undefined
      ? {}
      : { ownerPasswordHash: parsed.OWNER_PASSWORD_HASH }),
    ...(parsed.PROVIDER_BOT_ID === undefined
      ? {}
      : {
          providerBotIds: parsed.PROVIDER_BOT_ID.split(",")
            .map((value) => value.trim())
            .filter((value) => value !== ""),
        }),
    ...(parsed.GOOGLE_SHEET_ID === undefined ? {} : { googleSheetId: parsed.GOOGLE_SHEET_ID }),
    googleSheetName: parsed.GOOGLE_SHEET_NAME,
    ...(parsed.GOOGLE_SERVICE_ACCOUNT_FILE === undefined
      ? {}
      : { googleServiceAccountFile: parsed.GOOGLE_SERVICE_ACCOUNT_FILE }),
    ...(parsed.CRM_SKIN_SHEET_ID === undefined ? {} : { crmSkinSheetId: parsed.CRM_SKIN_SHEET_ID }),
    ...(parsed.CRM_ONLINE_SHEET_ID === undefined ? {} : { crmOnlineSheetId: parsed.CRM_ONLINE_SHEET_ID }),
    ...(parsed.WEBHOOK_TOKEN === undefined ? {} : { webhookToken: parsed.WEBHOOK_TOKEN }),
    ...metaConfig(parsed),
    ...instagramConfig(parsed),
  };
}

export function requireOpenAiApiKey(config: AppConfig): string {
  if (config.sendMode === "shadow" && config.openAiApiKey === undefined) {
    throw new Error("OPENAI_API_KEY is required when SEND_MODE=shadow");
  }
  if (config.openAiApiKey === undefined) {
    throw new Error("OPENAI_API_KEY is required to initialize the AI model client");
  }
  return config.openAiApiKey;
}
