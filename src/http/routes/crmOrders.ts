import type { FastifyInstance, FastifyReply } from "fastify";

import type { CrmOrderApi } from "../../crm/crmOrderApi.js";
import { visibleOrderPages } from "../../crm/crmOrderQueries.js";
import { CrmSearchError } from "../../crm/crmSearch.js";
import { CrmOrderError, creatablePages, type CrmOrderUser } from "../../crm/orderCreation.js";
import { CrmStatusError } from "../../crm/orderStatusService.js";
import {
  renderCrmForbidden,
  renderCrmHome,
  renderCrmNotFound,
  renderCrmOrderDetail,
  renderCrmOrderForm,
  renderCrmOrderList,
  type CrmPageUser,
} from "../../dashboard/crmPages.js";
import { resolvePrincipal, type CrmPrincipal, type PrincipalSource } from "./crm.js";

/**
 * Ecranele și API-ul formularului „Comandă nouă” (B05 pas 3), lista comenzilor și fișa comenzii (pas 4).
 *
 *   GET  /crm                  pagina de start: pentru orice cont autentificat
 *   GET  /crm/comanda-noua     formularul (HTML randat pe server)
 *   GET  /crm/comenzi          lista comenzilor, cu filtre și paginare (`order.view`; numai citire)
 *   GET  /crm/comenzi/:id      fișa comenzii (`order.view` pe pagina comenzii; 404 / 403 HTML)
 *   GET  /crm/api/clienti      căutarea clientului după telefon (`customer.search_phone`)
 *   GET  /crm/api/produse      căutarea în catalog
 *   POST /crm/api/comenzi      creează comanda (CSRF); dreptul `order.create` se verifică pe pagina aleasă
 *   POST /crm/api/comenzi/:id/status   schimbă statusul comenzii (CSRF, B05 pas 5): `{ action, idempotencyKey }`; dreptul
 *                              acțiunii se verifică pe pagina comenzii, iar scrierea în foaie o face bucla `crm:import --loop`
 *
 * Paginile HTML fără sesiune trimit la login; API-ul răspunde 401 JSON. Răspunsurile conțin date de clienți,
 * deci nu se păstrează în cache.
 */
export function registerCrmOrderRoutes(
  app: FastifyInstance,
  deps: { users: PrincipalSource; orders: CrmOrderApi },
): void {
  const userOf = (principal: CrmPrincipal): CrmOrderUser => ({
    id: principal.id,
    username: principal.username,
    role: principal.role,
    page: principal.page,
    active: principal.active,
  });
  const viewOf = (principal: CrmPrincipal): CrmPageUser => ({
    displayName: principal.displayName,
    role: principal.role,
    page: principal.page,
  });
  const html = (reply: FastifyReply): FastifyReply =>
    reply.header("cache-control", "no-store").type("text/html; charset=utf-8");

  /** Eroarea unui serviciu CRM → răspunsul HTTP; orice altă eroare ajunge la handlerul Fastify (500). */
  function sendError(reply: FastifyReply, error: unknown): FastifyReply {
    if (error instanceof CrmOrderError) {
      if (error.kind === "forbidden") return reply.code(403).send({ status: "forbidden" });
      if (error.kind === "sheet_not_configured") {
        return reply.code(503).send({ status: "sheet_not_configured", message: error.message });
      }
      return reply.code(400).send({
        status: "invalid_request",
        field: error.errors[0]?.field ?? null,
        message: error.message,
        errors: error.errors,
      });
    }
    if (error instanceof CrmSearchError) {
      return reply.code(400).send({ status: "invalid_request", field: error.field, message: error.message });
    }
    if (error instanceof CrmStatusError) {
      switch (error.kind) {
        case "forbidden":
          return reply.code(403).send({ status: "forbidden" });
        case "not_found":
          return reply.code(404).send({ status: "not_found" });
        case "invalid":
          return reply.code(400).send({ status: "invalid_request", field: error.field, message: error.message });
        case "refused":
          return reply.code(409).send({ status: "refused", reason: error.reason, message: error.message });
        case "sheet_not_configured":
          return reply.code(503).send({ status: "sheet_not_configured", message: error.message });
      }
    }
    throw error;
  }

  app.get("/crm", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.redirect("/auth/login");
    return html(reply).send(
      renderCrmHome(viewOf(principal), {
        canCreateOrder: creatablePages(principal).length > 0,
        canViewOrders: visibleOrderPages(principal).length > 0,
      }),
    );
  });

  app.get("/crm/comanda-noua", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.redirect("/auth/login");
    const pages = creatablePages(principal);
    if (pages.length === 0) {
      return html(reply)
        .code(403)
        .send(renderCrmForbidden(viewOf(principal), "Contul tău nu are dreptul să creeze comenzi."));
    }
    return html(reply).send(renderCrmOrderForm(viewOf(principal), pages));
  });

  app.get<{ Querystring: Record<string, unknown> }>("/crm/comenzi", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.redirect("/auth/login");
    const outcome = await deps.orders.listOrders(userOf(principal), request.query);
    if (outcome.kind === "forbidden") {
      return html(reply)
        .code(403)
        .send(renderCrmForbidden(viewOf(principal), "Contul tău nu are dreptul să vadă comenzile."));
    }
    return html(reply).send(renderCrmOrderList(viewOf(principal), outcome.list));
  });

  app.get<{ Params: { id: string } }>("/crm/comenzi/:id", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.redirect("/auth/login");
    const outcome = await deps.orders.getOrder(userOf(principal), request.params.id);
    if (outcome.kind === "not_found") {
      return html(reply).code(404).send(renderCrmNotFound(viewOf(principal), "Comanda nu a fost găsită."));
    }
    if (outcome.kind === "forbidden") {
      return html(reply)
        .code(403)
        .send(renderCrmForbidden(viewOf(principal), "Nu ai dreptul să vezi comanda de pe această pagină."));
    }
    return html(reply).send(renderCrmOrderDetail(viewOf(principal), outcome.order));
  });

  app.get<{ Querystring: { telefon?: unknown } }>("/crm/api/clienti", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
    const phone = request.query.telefon;
    reply.header("cache-control", "no-store");
    if (typeof phone !== "string" || phone.trim() === "") {
      return reply.code(400).send({ status: "invalid_request", field: "telefon", message: "Scrie telefonul clientului." });
    }
    try {
      return await deps.orders.searchCustomer(userOf(principal), phone);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get<{ Querystring: { q?: unknown } }>("/crm/api/produse", async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
    reply.header("cache-control", "no-store");
    const query = typeof request.query.q === "string" ? request.query.q : "";
    try {
      return { products: await deps.orders.searchProducts(userOf(principal), query) };
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post("/crm/api/comenzi", { onRequest: app.csrfProtection }, async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
    reply.header("cache-control", "no-store");
    try {
      const result = await deps.orders.createOrder(userOf(principal), request.body);
      return reply.code(result.created ? 201 : 200).send({
        status: result.created ? "created" : "already_created",
        orderId: result.orderId,
        externalKey: result.externalKey,
        page: result.page,
        totalAmount: result.totalAmount,
        sheet: result.sheet,
        message: result.message,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>("/crm/api/comenzi/:id/status", { onRequest: app.csrfProtection }, async (request, reply) => {
    const principal = await resolvePrincipal(request, deps.users);
    if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
    reply.header("cache-control", "no-store");
    try {
      const result = await deps.orders.changeStatus(userOf(principal), request.params.id, request.body);
      return reply.code(200).send({
        status: result.changed ? "changed" : "already_changed",
        orderId: result.orderId,
        action: result.action,
        orderStatus: result.status,
        legacyStatus: result.legacyStatus,
        statusLabel: result.statusLabel,
        sync: result.sync,
        message: result.message,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
