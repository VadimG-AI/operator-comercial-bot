import { readFileSync } from "node:fs";

import { loadConfig, requireOpenAiApiKey } from "./config.js";
import { createJobRepository } from "./queue/jobRepository.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrate.js";
import { createProcessEventJobHandler } from "./workers/processEventJob.js";
import { createFollowUpJobHandler } from "./workers/followUpJob.js";
import { createShadowReviewJobHandler } from "./workers/shadowReviewJob.js";
import { runWorker } from "./workers/runWorker.js";
import { OpenAiResponsesClient, OpenAiSellerV3Client } from "./ai/openAiClient.js";
import { OpenAiSellerV4Client } from "./ai/openAiSellerV4Client.js";
import { buildCatalog } from "./ai/sellerV3.js";
import { computeKnowledgeVersion } from "./ai/knowledgeVersion.js";
import { fetchProductPageContext } from "./ai/productPage.js";
import { loadRuntimeKnowledge } from "./ai/runtimeKnowledge.js";
import { publishRuntimeKnowledgeVersion } from "./control/knowledgeVersionGuard.js";
import { validateEnvironment } from "../scripts/validate-environment.js";
import { SendPulseHistoryClient } from "./channels/sendpulse/historyClient.js";
import { createPreSendGuard } from "./channels/sendpulse/preSendGuard.js";
import { SendPulseApiClient } from "./channels/sendpulse/client.js";
import { MetaGraphClient } from "./channels/meta/client.js";
import { InstagramGraphClient } from "./channels/instagram/client.js";
import {
  createMetaGraphConversationReader,
  fetchMetaPageMessages,
} from "./channels/meta/graphHistory.js";
import { fetchMetaPostContext } from "./channels/meta/postContext.js";
import { fetchMetaProfileName } from "./channels/meta/profile.js";
import { createMetaConversationReader } from "./channels/meta/localHistory.js";
import { createInstagramLocalConversationReader } from "./channels/instagram/localHistory.js";
import { createInstagramGraphConversationReader } from "./channels/instagram/graphHistory.js";
import {
  createInstagramWorkerWiring,
  shouldCreateOutboundService,
} from "./channels/instagram/workerWiring.js";
import {
  createOutboundService,
  createPostgresOutboundReplyStore,
} from "./channels/sendpulse/outboundService.js";
import { createRuntimeSwitchService } from "./control/runtimeSwitches.js";
import { createWriteOrderJobHandler } from "./workers/writeOrderJob.js";
import { createSendOrderConfirmationJobHandler } from "./workers/sendOrderConfirmationJob.js";
import { GoogleSheetsApiClient } from "./orders/googleSheetsClient.js";
import { createOrderService } from "./orders/orderService.js";
import { buildOrderCatalog } from "./orders/orderCatalog.js";
import { createSendReplyJobHandler } from "./workers/sendReplyJob.js";
import { createReconcileOutboundEchoJobHandler } from "./workers/reconcileOutboundEchoJob.js";

const config = loadConfig(process.env);
const reviewEnabled = config.sendMode !== "off";
const runtimeKnowledge = reviewEnabled || config.aiRegistersOrders
  ? loadRuntimeKnowledge(process.cwd())
  : undefined;
const runtimeKnowledgeVersion = runtimeKnowledge === undefined
  ? undefined
  : computeKnowledgeVersion(process.cwd());
const openAiApiKey = reviewEnabled ? requireOpenAiApiKey(config) : undefined;
const sendPulseHistoryClient =
  config.sendPulseApiKeyFile !== undefined
    ? new SendPulseHistoryClient(readFileSync(config.sendPulseApiKeyFile, "utf8"))
    : undefined;
const validation = validateEnvironment(config);
if (!validation.ok) throw new Error(validation.errors.join("; "));

const pool = createPool(config.databaseUrl);
const shutdownController = new AbortController();
const requestShutdown = () => shutdownController.abort();
const workerId = `ai-seller-worker-${process.pid}`;
const processEventHandler = createProcessEventJobHandler(pool, {
  shadowEnabled: reviewEnabled,
  sellerEngine: config.sellerEngine,
});
const runtimeSwitches = createRuntimeSwitchService(pool);
const reconcileOutboundEchoHandler = sendPulseHistoryClient === undefined
  ? undefined
  : createReconcileOutboundEchoJobHandler(pool, sendPulseHistoryClient);
const sendPulseApiClient =
  config.sendPulseApiKeyFile === undefined
    ? undefined
    : new SendPulseApiClient(readFileSync(config.sendPulseApiKeyFile, "utf8"));
const metaGraphClient =
  config.meta === undefined
    ? undefined
    : new MetaGraphClient({
        pageId: config.meta.pageId,
        pageAccessToken: readFileSync(config.meta.pageAccessTokenFile, "utf8"),
        graphVersion: config.meta.graphVersion,
      });
const metaGraphConfig =
  config.meta === undefined
    ? undefined
    : {
        pageId: config.meta.pageId,
        pageAccessToken: readFileSync(config.meta.pageAccessTokenFile, "utf8"),
        graphVersion: config.meta.graphVersion,
      };
const instagramWiring = createInstagramWorkerWiring(config.instagram, {
  readPageToken: (tokenFile) => readFileSync(tokenFile, "utf8"),
  createClient: (graphConfig) => new InstagramGraphClient({
    pageId: graphConfig.pageId,
    pageAccessToken: graphConfig.pageAccessToken,
    graphVersion: graphConfig.graphVersion,
  }),
  createConversationReader: (graphConfig) =>
    createInstagramGraphConversationReader(
      graphConfig,
      createInstagramLocalConversationReader(pool),
    ),
});
const instagramGraphClient = instagramWiring?.client;
const instagramConversationReader = instagramWiring?.conversationReader;
const metaPageMessages =
  metaGraphConfig === undefined
    ? undefined
    : (contactId: string) => fetchMetaPageMessages(metaGraphConfig, contactId);
const approvedCommercialSourceIds = [
  ...(runtimeKnowledge?.offers ?? [])
    .filter((offer) => offer.status === "active")
    .map((offer) => offer.sourceId),
  ...(runtimeKnowledge?.adRoutes ?? []).map((route) => route.sourceId),
];
const outboundService =
  shouldCreateOutboundService({
    sendPulseConfigured: sendPulseApiClient !== undefined,
    metaConfigured: metaGraphClient !== undefined,
    instagramConfigured: instagramWiring !== undefined,
    aiResponds: config.aiResponds,
    sendMode: config.sendMode,
  })
    ? createOutboundService({
        aiResponds: config.aiResponds,
        sendMode: config.sendMode,
        store: createPostgresOutboundReplyStore(pool),
        ...(sendPulseApiClient === undefined ? {} : { client: sendPulseApiClient }),
        ...(sendPulseHistoryClient === undefined
          ? {}
          : {
              contextGuard: createPreSendGuard(
                sendPulseHistoryClient,
                () => new Date(),
                approvedCommercialSourceIds,
                config.sellerEngine === "v4",
              ),
            }),
        ...(metaGraphClient === undefined
          ? {}
          : {
              metaClient: metaGraphClient,
              metaContextGuard: createPreSendGuard(
                createMetaGraphConversationReader(
                  metaGraphConfig!,
                  createMetaConversationReader(pool),
                ),
                () => new Date(),
                approvedCommercialSourceIds,
                config.sellerEngine === "v4",
              ),
            }),
        ...(instagramGraphClient === undefined || instagramConversationReader === undefined
          ? {}
          : {
              instagramClient: instagramGraphClient,
              instagramContextGuard: createPreSendGuard(
                instagramConversationReader,
                () => new Date(),
                approvedCommercialSourceIds,
                config.sellerEngine === "v4",
              ),
            }),
      })
    : undefined;
const sendReplyHandler =
  outboundService === undefined
    ? undefined
    : createSendReplyJobHandler(
        outboundService,
        () => runtimeSwitches.getSwitch("AI_RASPUNDE"),
      );
const orderService =
  config.aiRegistersOrders &&
  runtimeKnowledge !== undefined &&
  config.googleSheetId !== undefined &&
  config.googleServiceAccountFile !== undefined
    ? createOrderService({
        pool,
        catalog: buildOrderCatalog(runtimeKnowledge),
        sheets: new GoogleSheetsApiClient(
          config.googleSheetId,
          config.googleSheetName,
          config.googleServiceAccountFile,
        ),
      })
    : undefined;
const writeOrderHandler = createWriteOrderJobHandler({
  staticEnabled: config.aiRegistersOrders,
  runtimeSwitch: () => runtimeSwitches.getSwitch("AI_INREGISTREAZA_COMENZI"),
  registerOrder: async (orderId) => {
    if (orderService === undefined) {
      throw new Error("Order writes are not configured");
    }
    return orderService.registerOrder(orderId);
  },
  escalateStuckWrite: async (orderId, code) =>
    orderService === undefined ? false : orderService.escalateStuckWrite(orderId, code),
});
const sendOrderConfirmationHandler = createSendOrderConfirmationJobHandler({
  staticEnabled: config.aiResponds,
});
const shadowReviewHandler =
  openAiApiKey === undefined ||
  runtimeKnowledge === undefined ||
  runtimeKnowledgeVersion === undefined
    ? undefined
    : createShadowReviewJobHandler(
        pool,
        new OpenAiResponsesClient(
          openAiApiKey,
          config.aiModel,
          config.aiPromptVersion,
        ),
        config.aiModel,
        config.aiPromptVersion,
        runtimeKnowledge,
        sendPulseHistoryClient,
        {
          replyMode: config.sendMode === "off" ? "shadow" : config.sendMode,
          autoRegisterOrders: config.sendMode === "live" && config.aiRegistersOrders,
          sellerEngine: config.sellerEngine,
          knowledgeVersion: runtimeKnowledgeVersion,
          ...(metaPageMessages === undefined ? {} : { pageMessages: metaPageMessages }),
          productPageReader: fetchProductPageContext,
          ...(metaGraphConfig === undefined
            ? {}
            : {
                postContextReader: (postId: string) => fetchMetaPostContext(metaGraphConfig, postId),
                profileNameReader: (contactId, channel) =>
                  fetchMetaProfileName(metaGraphConfig, contactId, channel),
              }),
          sellerV3: new OpenAiSellerV3Client(openAiApiKey, config.aiModel, {
            playbook: runtimeKnowledge.playbook ?? "",
            catalog: buildCatalog(runtimeKnowledge),
          }),
          sellerV4: new OpenAiSellerV4Client(openAiApiKey, config.aiModel),
        },
      );
const followUpHandler =
  runtimeKnowledge === undefined ||
  runtimeKnowledgeVersion === undefined ||
  config.sellerEngine === "v4" ||
  (config.sendMode !== "approval" && config.sendMode !== "live")
    ? undefined
    : createFollowUpJobHandler({
        pool,
        knowledge: runtimeKnowledge,
        knowledgeVersion: runtimeKnowledgeVersion,
        enabled: () => runtimeSwitches.getSwitch("AI_RASPUNDE"),
        replyMode: config.sendMode,
        ...(metaPageMessages === undefined ? {} : { pageMessages: metaPageMessages }),
        ...(openAiApiKey === undefined
          ? {}
          : {
              sellerV3: {
                client: new OpenAiSellerV3Client(openAiApiKey, config.aiModel, {
                  playbook: runtimeKnowledge.playbook ?? "",
                  catalog: buildCatalog(runtimeKnowledge),
                }),
                playbook: runtimeKnowledge.playbook ?? "",
                catalog: buildCatalog(runtimeKnowledge),
              },
            }),
      });

process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);

try {
  await runMigrations(pool);
  if (runtimeKnowledgeVersion !== undefined) {
    await publishRuntimeKnowledgeVersion(pool, runtimeKnowledgeVersion);
  }
  await runWorker(
    {
      repository: createJobRepository(pool),
      workerId,
      leaseSeconds: 60,
      pollIntervalMs: 1_000,
      handler: (job) => {
        if (job.jobType === "PROCESS_EVENT") return processEventHandler(job);
        if (job.jobType === "RECONCILE_OUTBOUND_ECHO") {
          if (reconcileOutboundEchoHandler === undefined) {
            throw new Error("RECONCILE_OUTBOUND_ECHO requires SendPulse API configuration");
          }
          return reconcileOutboundEchoHandler(job);
        }
        if (job.jobType === "GENERATE_SHADOW_REVIEW") {
          if (shadowReviewHandler === undefined) {
            throw new Error(
              "GENERATE_SHADOW_REVIEW requires SEND_MODE=shadow",
            );
          }
          return shadowReviewHandler(job);
        }
        if (job.jobType === "FOLLOW_UP") {
          return followUpHandler === undefined
            ? Promise.resolve("follow-up:skipped:not_configured")
            : followUpHandler(job);
        }
        if (job.jobType === "WRITE_ORDER") return writeOrderHandler(job);
        if (job.jobType === "SEND_ORDER_CONFIRMATION") {
          return sendOrderConfirmationHandler(job);
        }
        if (job.jobType === "SEND_REPLY") {
          if (sendReplyHandler === undefined) {
            throw new Error("SEND_REPLY requires SendPulse or Meta API configuration");
          }
          return sendReplyHandler(job);
        }
        throw new Error(`Unsupported worker job type: ${job.jobType}`);
      },
    },
    shutdownController.signal,
  );
} catch (error) {
  console.error("AI seller worker failed", error);
  process.exitCode = 1;
} finally {
  process.off("SIGINT", requestShutdown);
  process.off("SIGTERM", requestShutdown);
  await pool.end();
}
