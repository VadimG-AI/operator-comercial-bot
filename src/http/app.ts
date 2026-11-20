import Fastify, { type FastifyInstance } from "fastify";

import type { ConversationControl } from "../control/conversationControl.js";
import type { createRuntimeSwitchService } from "../control/runtimeSwitches.js";
import type { CrmOrderApi } from "../crm/crmOrderApi.js";
import type { OwnerAuthenticator } from "../dashboard/auth.js";
import type { createDashboardViews } from "../dashboard/viewModels.js";
import type { CrmUserRepository } from "../db/crmUserRepository.js";
import type { createOrderApprovalService } from "../orders/orderApprovalService.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerControlRoutes } from "./routes/control.js";
import { registerConversationRoutes } from "./routes/conversations.js";
import { registerCrmRoutes } from "./routes/crm.js";
import { registerCrmOrderRoutes } from "./routes/crmOrders.js";
import { registerDashboardRoutes } from "./routes/dashboard.js";
import { registerOrderRoutes } from "./routes/orders.js";
import {
  registerSendPulseWebhook,
  type SendPulseWebhookDependencies,
} from "./routes/sendpulseWebhook.js";
import {
  registerMetaWebhook,
  type MetaWebhookDependencies,
} from "./routes/metaWebhook.js";
import {
  registerInstagramWebhook,
  type InstagramWebhookDependencies,
} from "./routes/instagramWebhook.js";

export type AppDependencies = {
  readiness: () => Promise<boolean>;
  operationalStatus?: () => Promise<{
    environment: string;
    switches: { AI_RASPUNDE: boolean; AI_INREGISTREAZA_COMENZI: boolean };
  }>;
  sendPulseWebhook?: SendPulseWebhookDependencies;
  metaWebhook?: MetaWebhookDependencies;
  instagramWebhook?: InstagramWebhookDependencies;
  dashboard?: {
    auth: OwnerAuthenticator;
    sessionSecret: string;
    sessionSalt: string;
    production: boolean;
    views: ReturnType<typeof createDashboardViews>;
    switches: ReturnType<typeof createRuntimeSwitchService>;
    conversations: ConversationControl;
    orderApprovals: ReturnType<typeof createOrderApprovalService>;
    /** Conturile și rolurile CRM (B05); fără el rutele `/crm/*` nu se înregistrează. */
    crmUsers?: CrmUserRepository;
    /** Formularul „Comandă nouă” și căutările lui (B05 pas 3); are nevoie de `crmUsers`. */
    crmOrders?: CrmOrderApi;
  };
};

export function buildApp(deps: AppDependencies): FastifyInstance {
  const app = Fastify({
    logger: false,
    // API-ul rulează în spatele Caddy (infra/Caddyfile: `reverse_proxy api:3000`), iar portul 3000 e expus
    // doar în rețeaua internă Docker. X-Forwarded-For se crede numai dacă peer-ul direct e o adresă
    // privată, ca `request.ip` (limita de login pe IP) să fie clientul real, iar un client din afară
    // să nu-și poată falsifica IP-ul.
    trustProxy: ["loopback", "linklocal", "uniquelocal"],
  });

  app.get("/health/live", async () => ({ status: "ok" }));

  app.get("/health/ready", async (_request, reply) => {
    const ready = await deps.readiness();

    if (!ready) {
      return reply.code(503).send({ status: "not_ready" });
    }

    if (deps.operationalStatus === undefined) return { status: "ready" };
    return { status: "ready", ...(await deps.operationalStatus()) };
  });

  if (deps.sendPulseWebhook !== undefined) {
    registerSendPulseWebhook(app, deps.sendPulseWebhook);
  }

  if (deps.metaWebhook !== undefined) {
    registerMetaWebhook(app, deps.metaWebhook);
  }

  if (deps.instagramWebhook !== undefined) {
    registerInstagramWebhook(app, deps.instagramWebhook);
  }

  if (deps.dashboard !== undefined) {
    app.register(async (ownerApp) => {
      await registerAuthRoutes(ownerApp, deps.dashboard!);
      registerControlRoutes(ownerApp, deps.dashboard!.switches);
      registerConversationRoutes(ownerApp, deps.dashboard!.conversations);
      registerDashboardRoutes(ownerApp, deps.dashboard!.views);
      registerOrderRoutes(ownerApp, deps.dashboard!.orderApprovals);
      if (deps.dashboard!.crmUsers !== undefined) {
        registerCrmRoutes(ownerApp, deps.dashboard!.crmUsers);
        if (deps.dashboard!.crmOrders !== undefined) {
          registerCrmOrderRoutes(ownerApp, { users: deps.dashboard!.crmUsers, orders: deps.dashboard!.crmOrders });
        }
      }
    });
  }

  return app;
}
