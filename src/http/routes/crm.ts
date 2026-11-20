import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import {
  CRM_USERNAME_PATTERN,
  ENV_OWNER_ID,
  can,
  isCrmPage,
  isCrmRole,
  listAllowedActions,
  normalizeCrmUsername,
  type CrmAction,
  type CrmPage,
  type CrmPermissionContext,
  type CrmSessionUser,
} from "../../crm/permissions.js";
import {
  CRM_DISPLAY_NAME_MAX_LENGTH,
  CrmUserError,
  isValidCrmPassword,
  type CrmActor,
  type CrmUserRepository,
} from "../../db/crmUserRepository.js";

/**
 * Contul care face cererea, după verificarea stării lui actuale. `displayName` e numele afișat în ecran
 * (la ownerul din env, numele de utilizator); nu intră în cookie și nu iese în `/crm/me`.
 */
export type CrmPrincipal = CrmSessionUser & { active: true; displayName: string };

export type PrincipalSource = Pick<CrmUserRepository, "findActiveById">;

/**
 * Contul din sesiune, cu rolul și pagina citite din baza de date la fiecare cerere: un cont
 * dezactivat (sau cu rol schimbat) pierde accesul imediat, nu la expirarea cookie-ului.
 * Ownerul din env nu are rând în `crm_users`; rolul lui vine din env, nu din cookie.
 */
export async function resolvePrincipal(
  request: FastifyRequest,
  users: PrincipalSource,
): Promise<CrmPrincipal | undefined> {
  const session = request.session.get("crmUser");
  if (session === undefined) return undefined;
  if (session.id === ENV_OWNER_ID) {
    return {
      id: ENV_OWNER_ID,
      username: session.username,
      role: "owner",
      page: null,
      active: true,
      displayName: session.username,
    };
  }
  const current = await users.findActiveById(session.id);
  if (current === undefined) {
    // Cont dezactivat sau șters: sesiunea nu mai e valabilă.
    request.session.delete();
    return undefined;
  }
  return {
    id: current.id,
    username: current.username,
    role: current.role,
    page: current.page,
    active: true,
    displayName: current.displayName,
  };
}

const principals = new WeakMap<FastifyRequest, CrmPrincipal>();

/** Contul verificat de `requirePermission` pentru cererea curentă. */
export function currentPrincipal(request: FastifyRequest): CrmPrincipal {
  const principal = principals.get(request);
  if (principal === undefined) throw new Error("crm_principal_missing: ruta nu trece prin requirePermission");
  return principal;
}

/**
 * `requirePermission(action, ctx?)` întoarce un `preHandler` Fastify: 401 fără sesiune validă,
 * 403 când `can(...)` refuză, altfel cererea merge mai departe cu contul în `currentPrincipal`.
 */
export function createRequirePermission(users: PrincipalSource) {
  return function requirePermission(action: CrmAction, ctx?: CrmPermissionContext) {
    return async function permissionGuard(
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<FastifyReply | undefined> {
      const principal = await resolvePrincipal(request, users);
      if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
      if (!can(principal, action, ctx)) return reply.code(403).send({ status: "forbidden" });
      principals.set(request, principal);
      return undefined;
    };
  };
}

function readBody(request: FastifyRequest): Record<string, unknown> {
  const body: unknown = request.body;
  return typeof body === "object" && body !== null && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}

function invalidField(reply: FastifyReply, field: string): FastifyReply {
  return reply.code(400).send({ status: "invalid_request", field });
}

export function registerCrmRoutes(app: FastifyInstance, users: CrmUserRepository): void {
  const requirePermission = createRequirePermission(users);
  const actorOf = (request: FastifyRequest): CrmActor => ({
    type: "human",
    id: currentPrincipal(request).username,
  });

  app.get("/crm/me", async (request, reply) => {
    const principal = await resolvePrincipal(request, users);
    if (principal === undefined) return reply.code(401).send({ status: "unauthorized" });
    return {
      user: {
        id: principal.id,
        username: principal.username,
        role: principal.role,
        page: principal.page,
      },
      actions: listAllowedActions(principal),
    };
  });

  app.get("/crm/users", { preHandler: requirePermission("users.manage") }, async () => ({
    users: await users.listUsers(),
  }));

  app.post(
    "/crm/users",
    { onRequest: app.csrfProtection, preHandler: requirePermission("users.manage") },
    async (request, reply) => {
      const body = readBody(request);
      const username = typeof body.username === "string" ? normalizeCrmUsername(body.username) : "";
      if (!CRM_USERNAME_PATTERN.test(username)) return invalidField(reply, "username");
      const displayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
      if (displayName === "" || displayName.length > CRM_DISPLAY_NAME_MAX_LENGTH) {
        return invalidField(reply, "displayName");
      }
      const role = body.role;
      if (!isCrmRole(role)) return invalidField(reply, "role");
      // Operatorul are pagina lui (Skin Look sau Online); celelalte roluri nu au pagină.
      const page = body.page ?? null;
      if (role === "operator" ? !isCrmPage(page) : page !== null) return invalidField(reply, "page");
      const password = body.password;
      if (!isValidCrmPassword(password)) return invalidField(reply, "password");

      try {
        const user = await users.createUser(
          { username, displayName, role, page: page as CrmPage | null, password },
          actorOf(request),
        );
        return reply.code(201).send({ user });
      } catch (error) {
        if (error instanceof CrmUserError && error.code === "username_taken") {
          return reply.code(409).send({ status: "username_taken" });
        }
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/crm/users/:id/password",
    { onRequest: app.csrfProtection, preHandler: requirePermission("users.manage") },
    async (request, reply) => {
      const password = readBody(request).password;
      if (!isValidCrmPassword(password)) return invalidField(reply, "password");
      const changed = await users.setPassword(request.params.id, password, actorOf(request));
      if (!changed) return reply.code(404).send({ status: "not_found" });
      return { status: "password_changed" };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/crm/users/:id/active",
    { onRequest: app.csrfProtection, preHandler: requirePermission("users.manage") },
    async (request, reply) => {
      const active = readBody(request).active;
      if (typeof active !== "boolean") return invalidField(reply, "active");
      const user = await users.setActive(request.params.id, active, actorOf(request));
      if (user === undefined) return reply.code(404).send({ status: "not_found" });
      return { status: active ? "activated" : "deactivated", user };
    },
  );
}
