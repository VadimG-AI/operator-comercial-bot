import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { FastifyInstance } from "fastify";

import { renderDashboard } from "../../dashboard/render.js";
import type { createDashboardViews } from "../../dashboard/viewModels.js";

type DashboardViews = ReturnType<typeof createDashboardViews>;

function isOwner(request: { session: { get(key: "owner"): string | undefined } }): boolean {
  return request.session.get("owner") !== undefined;
}

export function registerDashboardRoutes(app: FastifyInstance, views: DashboardViews): void {
  const asset = (name: "dashboard.css" | "dashboard.js") =>
    readFile(fileURLToPath(new URL(`../../dashboard/assets/${name}`, import.meta.url)), "utf8");
  app.get("/assets/dashboard.css", async (_request, reply) =>
    reply.type("text/css; charset=utf-8").send(await asset("dashboard.css")),
  );
  app.get("/assets/dashboard.js", async (_request, reply) =>
    reply.type("text/javascript; charset=utf-8").send(await asset("dashboard.js")),
  );
  app.get("/", async (request, reply) => {
    if (!isOwner(request)) return reply.redirect("/auth/login");
    return reply.type("text/html; charset=utf-8").send(renderDashboard(await views.buildSystemStatus()));
  });
  app.get("/api/status", async (request, reply) => {
    if (!isOwner(request)) return reply.code(401).send({ status: "unauthorized" });
    return views.buildSystemStatus();
  });
  app.get<{ Querystring: { state?: string; limit?: string } }>(
    "/api/conversations",
    async (request, reply) => {
      if (!isOwner(request)) return reply.code(401).send({ status: "unauthorized" });
      return views.listConversationViews({
        ...(request.query.state === undefined ? {} : { state: request.query.state }),
        ...(request.query.limit === undefined ? {} : { limit: Number(request.query.limit) }),
      });
    },
  );
  app.get("/api/replies/pending", async (request, reply) => {
    if (!isOwner(request)) return reply.code(401).send({ status: "unauthorized" });
    return views.listPendingReplyViews();
  });
  app.get("/api/operator-handoffs", async (request, reply) => {
    if (!isOwner(request)) return reply.code(401).send({ status: "unauthorized" });
    return views.listOperatorHandoffViews();
  });
  app.get("/api/orders/pending", async (request, reply) => {
    if (!isOwner(request)) return reply.code(401).send({ status: "unauthorized" });
    return views.listPendingOrderViews();
  });
}
