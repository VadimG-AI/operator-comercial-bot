import { readFileSync } from "node:fs";

import { loadConfig, usesSecureDashboardCookie } from "./config.js";
import { createConversationControl } from "./control/conversationControl.js";
import { createManualTakeoverService } from "./control/manualTakeover.js";
import { describeSendPulsePayload } from "./channels/sendpulse/schemas.js";
import {
  createRuntimeSwitchService,
  enforceInitialBootSafety,
} from "./control/runtimeSwitches.js";
import { createCrmOrderApi } from "./crm/crmOrderApi.js";
import { createCrmSheetWriterFromConfig } from "./crm/crmSheetWriter.js";
import { createUserAuthenticator } from "./dashboard/auth.js";
import { createDashboardViews } from "./dashboard/viewModels.js";
import { createOrderApprovalService } from "./orders/orderApprovalService.js";
import { createCrmUserRepository } from "./db/crmUserRepository.js";
import { createEventRepository } from "./db/eventRepository.js";
import { runMigrations } from "./db/migrate.js";
import { createPool, createReadinessProbe } from "./db/pool.js";
import { buildApp } from "./http/app.js";
import { validateEnvironment } from "../scripts/validate-environment.js";

const config = loadConfig(process.env);
const validation = validateEnvironment(config, { requireOrderWriterCredentials: false });
if (!validation.ok) throw new Error(validation.errors.join("; "));
const pool = createPool(config.databaseUrl);
const eventRepository = createEventRepository(pool);
const crmUsers = createCrmUserRepository(pool);
// Formularul „Comandă nouă” scrie în foile `Precomenzi` din CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID; fără ele refuză salvarea.
const crmOrders = createCrmOrderApi({ pool, writer: createCrmSheetWriterFromConfig(config) });
const manualTakeover = createManualTakeoverService(pool, { reconcileOutboundEchoes: true });
const dashboardConfigured =
  config.sessionSecret !== undefined &&
  config.sessionSalt !== undefined &&
  config.ownerUsername !== undefined &&
  config.ownerPasswordHash !== undefined;
function createCachedOperationalStatus() {
  let cached: { expiresAt: number; value: Awaited<ReturnType<typeof read>> } | undefined;
  async function read() {
    const switches = await pool.query<{ key: string; enabled: boolean }>(
      `SELECT key, enabled FROM runtime_switches
       WHERE key IN ('AI_RASPUNDE', 'AI_INREGISTREAZA_COMENZI')`,
    );
    const flags = Object.fromEntries(switches.rows.map((row) => [row.key, row.enabled]));
    return {
      environment: config.environmentId,
      switches: {
        AI_RASPUNDE: flags.AI_RASPUNDE ?? false,
        AI_INREGISTREAZA_COMENZI: flags.AI_INREGISTREAZA_COMENZI ?? false,
      },
    };
  }
  return async () => {
    if (cached !== undefined && Date.now() < cached.expiresAt) return cached.value;
    const value = await read();
    cached = { expiresAt: Date.now() + 5_000, value };
    return value;
  };
}

const app = buildApp({
  // `/health/ready` e public: `SELECT 1` și citirea comutatoarelor, rezultat refolosit 5 s,
  // fără scrieri în DB (audit A-2). Comutatoarele rămân vizibile pentru poarta smoke-test de după deploy.
  readiness: createReadinessProbe(pool),
  operationalStatus: createCachedOperationalStatus(),
  ...(config.webhookToken !== undefined && config.providerBotIds !== undefined
    ? {
        sendPulseWebhook: {
          endpointToken: config.webhookToken,
          allowedBotIds: new Set(config.providerBotIds),
          ingestEvent: eventRepository.ingestEvent,
          observeOutbound: manualTakeover.observeOutboundMessage,
          auditRejected: async (reason: string, payload: unknown) => {
            await pool.query(
              `INSERT INTO audit_log
                 (actor_type, actor_id, action, entity_type, details)
               VALUES ('provider', 'sendpulse', 'webhook_rejected', 'webhook', $1::jsonb)`,
              [JSON.stringify({ reason, diagnostics: describeSendPulsePayload(payload) })],
            );
          },
        },
      }
    : {}),
  ...(config.meta !== undefined
    ? {
        metaWebhook: {
          pageId: config.meta.pageId,
          appId: config.meta.appId,
          appSecret: readFileSync(config.meta.appSecretFile, "utf8").trim(),
          verifyToken: config.meta.verifyToken,
          ingestEvent: eventRepository.ingestEvent,
          observeOutbound: manualTakeover.observeOutboundMessage,
          auditRejected: async (reason: string) => {
            await pool.query(
              `INSERT INTO audit_log
                 (actor_type, actor_id, action, entity_type, details)
               VALUES ('provider', 'meta', 'webhook_rejected', 'webhook', $1::jsonb)`,
              [JSON.stringify({ reason })],
            );
          },
        },
      }
    : {}),
  ...(config.instagram !== undefined
    ? {
        instagramWebhook: {
          appId: config.instagram.appId,
          businessId: config.instagram.businessId,
          appSecret: readFileSync(config.instagram.appSecretFile, "utf8").trim(),
          verifyToken: config.instagram.verifyToken,
          ingestEvent: eventRepository.ingestEvent,
          observeOutboundMessage: manualTakeover.observeOutboundMessage,
          auditRejected: async (reason: string, count: number) => {
            await pool.query(
              `INSERT INTO audit_log
                 (actor_type, actor_id, action, entity_type, details)
               VALUES ('provider', 'instagram', 'webhook_rejected', 'webhook', $1::jsonb)`,
              [JSON.stringify({ reason, count })],
            );
          },
        },
      }
    : {}),
  ...(dashboardConfigured
    ? {
        dashboard: {
          // Ownerul din env intră ca până acum; apoi conturile active din `crm_users` (B05).
          auth: createUserAuthenticator({
            owner: {
              username: config.ownerUsername!,
              passwordHash: config.ownerPasswordHash!,
            },
            users: crmUsers,
          }),
          sessionSecret: config.sessionSecret!,
          sessionSalt: config.sessionSalt!,
          production: usesSecureDashboardCookie(config.mode),
          views: createDashboardViews(pool, {
            providerStatus: async () => "not_checked",
            openAiCost: async () => "unknown",
            sendPulseUtilization: async () => "unknown",
            backupAge: async () => "unknown",
          }),
          switches: createRuntimeSwitchService(pool),
          conversations: createConversationControl(pool),
          orderApprovals: createOrderApprovalService(pool),
          crmUsers,
          crmOrders,
        },
      }
    : {}),
});
app.addHook("onClose", async () => pool.end());

try {
  await runMigrations(pool);
  if (config.initialBoot) await enforceInitialBootSafety(pool, "startup");
  await app.listen({ host: "0.0.0.0", port: config.port });
} catch (error) {
  app.log.error(error);
  await app.close();
  process.exitCode = 1;
}
