import { describe, expect, test } from "vitest";

import { loadConfig, usesSecureDashboardCookie } from "../../src/config.js";

const databaseUrl = "postgresql://ai_seller:test@localhost:5432/ai_seller_test";

describe("loadConfig", () => {
  test("defaults_all_mutations_to_off", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
    });

    expect(config.mode).toBe("development");
    expect(config.sendMode).toBe("off");
    expect(config.aiResponds).toBe(false);
    expect(config.aiRegistersOrders).toBe(false);
    expect(config.displayTimezone).toBe("Europe/Chisinau");
  });

  test("defaults_seller_engine_to_v3", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
    });

    expect(config.sellerEngine).toBe("v3");
  });

  test("accepts_v4_as_the_seller_engine", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      SELLER_ENGINE: "v4",
    });

    expect(config.sellerEngine).toBe("v4");
  });

  test("rejects_an_unknown_seller_engine", () => {
    expect(() =>
      loadConfig({
        APP_MODE: "development",
        DATABASE_URL: databaseUrl,
        SELLER_ENGINE: "v5",
      }),
    ).toThrow();
  });

  test("defaults_shadow_model_settings_without_requiring_an_api_key", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
    });

    expect(config.aiModel).toBe("gpt-6-luna");
    expect(config.aiPromptVersion).toBe("seller-v1-shadow");
    expect(config.openAiApiKey).toBeUndefined();
  });

  test("keeps SendPulse referral enrichment unconfigured by default", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      SEND_MODE: "shadow",
    });

    expect(config.sendPulseApiKeyFile).toBeUndefined();
  });

  test("accepts the mounted SendPulse key path without exposing a token", () => {
    const config = loadConfig({
      APP_MODE: "staging",
      DATABASE_URL: databaseUrl,
      SEND_MODE: "shadow",
      SENDPULSE_API_KEY_FILE: "/run/secrets/sendpulse-api-key",
    });

    expect(config.sendPulseApiKeyFile).toBe("/run/secrets/sendpulse-api-key");
  });

  test("treats an empty optional SendPulse key path as unconfigured", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      SEND_MODE: "shadow",
      SENDPULSE_API_KEY_FILE: "",
    });

    expect(config.sendPulseApiKeyFile).toBeUndefined();
  });

  test("loads Google Sheets order-write settings without exposing credentials", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      GOOGLE_SHEET_ID: "sheet-id",
      GOOGLE_SHEET_NAME: "Precomenzi noi",
      GOOGLE_SERVICE_ACCOUNT_FILE: "/run/secrets/google-service-account",
    });

    expect(config.googleSheetId).toBe("sheet-id");
    expect(config.googleSheetName).toBe("Precomenzi noi");
    expect(config.googleServiceAccountFile).toBe(
      "/run/secrets/google-service-account",
    );
  });

  test("accepts_an_optional_api_key_without_exposing_its_value", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      OPENAI_API_KEY: "test-value",
    });

    expect(typeof config.openAiApiKey).toBe("string");
  });

  test("requires_an_api_key_for_shadow_worker_start_without_disclosing_it", async () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      SEND_MODE: "shadow",
    });
    const configModule = await import("../../src/config.js");

    expect(configModule.requireOpenAiApiKey).toBeTypeOf("function");
    if (configModule.requireOpenAiApiKey === undefined) return;

    expect(() => configModule.requireOpenAiApiKey(config)).toThrow(
      "OPENAI_API_KEY is required when SEND_MODE=shadow",
    );
  });

  test("rejects_missing_database_url", () => {
    expect(() => loadConfig({ APP_MODE: "development" })).toThrow(
      /DATABASE_URL/,
    );
  });

  test("rejects_placeholder_secret_in_production", () => {
    expect(() =>
      loadConfig({
        APP_MODE: "production",
        DATABASE_URL: databaseUrl,
        SESSION_SECRET: "CHANGE_ME_session_secret",
      }),
    ).toThrow(/placeholder|CHANGE_ME/i);
  });

  test("uses secure dashboard cookies outside local development", () => {
    expect(usesSecureDashboardCookie("development")).toBe(false);
    expect(usesSecureDashboardCookie("staging")).toBe(true);
    expect(usesSecureDashboardCookie("production")).toBe(true);
  });

  test("accepts a comma-separated allowlist of provider bot ids", () => {
    const config = loadConfig({
      APP_MODE: "staging",
      DATABASE_URL: databaseUrl,
      PROVIDER_BOT_ID: "bot-messenger, bot-instagram",
    });

    expect(config.providerBotIds).toEqual(["bot-messenger", "bot-instagram"]);
  });

  test("leaves_instagram_disabled_when_all_variables_are_absent", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
    });

    expect(config.instagram).toBeUndefined();
    expect(config.meta).toBeUndefined();
  });

  test("loads_complete_instagram_configuration", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      META_APP_ID: "meta-app",
      META_PAGE_ID: "meta-page",
      META_VERIFY_TOKEN: "meta-verify",
      META_APP_SECRET_FILE: "/run/secrets/meta-app-secret",
      META_PAGE_ACCESS_TOKEN_FILE: "/run/secrets/meta-page-token",
      META_GRAPH_VERSION: "v23.0",
      INSTAGRAM_APP_ID: "instagram-app",
      INSTAGRAM_PAGE_ID: "instagram-page",
      INSTAGRAM_BUSINESS_ID: "instagram-business",
      INSTAGRAM_VERIFY_TOKEN: "instagram-verify",
      INSTAGRAM_APP_SECRET_FILE: "/run/secrets/instagram-app-secret",
      INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: "/run/secrets/instagram-page-token",
    });

    expect(config.instagram).toEqual({
      appId: "instagram-app",
      pageId: "instagram-page",
      businessId: "instagram-business",
      verifyToken: "instagram-verify",
      appSecretFile: "/run/secrets/instagram-app-secret",
      pageAccessTokenFile: "/run/secrets/instagram-page-token",
      graphVersion: "v26.0",
    });
    expect(config.meta?.graphVersion).toBe("v23.0");
    expect(config.instagram?.graphVersion).not.toBe(config.meta?.graphVersion);
  });

  test("rejects_every_partial_instagram_configuration", () => {
    const required = [
      "INSTAGRAM_APP_ID",
      "INSTAGRAM_PAGE_ID",
      "INSTAGRAM_BUSINESS_ID",
      "INSTAGRAM_VERIFY_TOKEN",
      "INSTAGRAM_APP_SECRET_FILE",
      "INSTAGRAM_PAGE_ACCESS_TOKEN_FILE",
    ] as const;
    const values: Record<(typeof required)[number], string> = {
      INSTAGRAM_APP_ID: "instagram-app",
      INSTAGRAM_PAGE_ID: "instagram-page",
      INSTAGRAM_BUSINESS_ID: "instagram-business",
      INSTAGRAM_VERIFY_TOKEN: "instagram-verify",
      INSTAGRAM_APP_SECRET_FILE: "/run/secrets/instagram-app-secret",
      INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: "/run/secrets/instagram-page-token",
    };

    for (let mask = 1; mask < 2 ** required.length - 1; mask += 1) {
      const env: NodeJS.ProcessEnv = {
        APP_MODE: "development",
        DATABASE_URL: databaseUrl,
      };
      required.forEach((key, index) => {
        if ((mask & (1 << index)) !== 0) env[key] = values[key];
      });

      expect(() => loadConfig(env)).toThrowError(
        new Error("Instagram configuration is incomplete"),
      );
    }
  });

  test("disables_instagram_when_all_example_values_are_empty", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      INSTAGRAM_APP_ID: "",
      INSTAGRAM_PAGE_ID: "",
      INSTAGRAM_BUSINESS_ID: "",
      INSTAGRAM_VERIFY_TOKEN: "",
      INSTAGRAM_APP_SECRET_FILE: "",
      INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: "",
      INSTAGRAM_GRAPH_VERSION: "",
    });

    expect(config.instagram).toBeUndefined();
  });

  test("uses_default_instagram_graph_version_when_optional_value_is_empty", () => {
    const config = loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      INSTAGRAM_APP_ID: "instagram-app",
      INSTAGRAM_PAGE_ID: "instagram-page",
      INSTAGRAM_BUSINESS_ID: "instagram-business",
      INSTAGRAM_VERIFY_TOKEN: "instagram-verify",
      INSTAGRAM_APP_SECRET_FILE: "/run/secrets/instagram-app-secret",
      INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: "/run/secrets/instagram-page-token",
      INSTAGRAM_GRAPH_VERSION: "",
    });

    expect(config.instagram?.graphVersion).toBe("v26.0");
  });

  test("rejects_partial_instagram_configuration_with_empty_values_exactly", () => {
    expect(() => loadConfig({
      APP_MODE: "development",
      DATABASE_URL: databaseUrl,
      INSTAGRAM_APP_ID: "instagram-app",
      INSTAGRAM_PAGE_ID: "",
      INSTAGRAM_BUSINESS_ID: "",
      INSTAGRAM_VERIFY_TOKEN: "",
      INSTAGRAM_APP_SECRET_FILE: "",
      INSTAGRAM_PAGE_ACCESS_TOKEN_FILE: "",
      INSTAGRAM_GRAPH_VERSION: "",
    })).toThrowError(new Error("Instagram configuration is incomplete"));
  });
});
