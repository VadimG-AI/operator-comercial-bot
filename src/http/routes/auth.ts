import csrfProtection from "@fastify/csrf-protection";
import secureSession from "@fastify/secure-session";
import type { FastifyInstance } from "fastify";

import { ENV_OWNER_ID, type CrmSessionUser } from "../../crm/permissions.js";
import type { OwnerAuthenticator } from "../../dashboard/auth.js";

declare module "@fastify/secure-session" {
  interface SessionData {
    /** Deschide rutele vânzătorului AI; se setează numai pentru rolul `owner`. */
    owner?: string;
    /** Contul CRM autentificat, pentru toate rolurile. */
    crmUser?: CrmSessionUser;
  }
}

export async function registerAuthRoutes(
  app: FastifyInstance,
  options: {
    auth: OwnerAuthenticator;
    sessionSecret: string;
    sessionSalt: string;
    production: boolean;
  },
): Promise<void> {
  await app.register(secureSession, {
    secret: options.sessionSecret,
    salt: options.sessionSalt,
    cookieName: "__Host-skin_session",
    cookie: {
      path: "/",
      httpOnly: true,
      secure: options.production,
      sameSite: "strict",
    },
  });
  await app.register(csrfProtection, {
    sessionPlugin: "@fastify/secure-session",
    getToken: (request) => request.headers["x-csrf-token"] as string | undefined,
  });

  app.get("/auth/csrf", async (_request, reply) => ({
    csrfToken: await reply.generateCsrf(),
  }));

  app.get("/auth/login", async (_request, reply) => {
    const csrfToken = await reply.generateCsrf();
    return reply.type("text/html; charset=utf-8").send(`<!doctype html>
<html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Autentificare Skin Look</title></head>
<body><main><h1>Autentificare</h1><form id="login"><label>Utilizator <input name="username" autocomplete="username" required></label><label>Parolă <input name="password" type="password" autocomplete="current-password" required></label><button type="submit">Intră</button></form><p id="error" role="alert"></p></main>
<script>document.querySelector('#login').addEventListener('submit',async(e)=>{e.preventDefault();const f=new FormData(e.target);const r=await fetch('/auth/login',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':${JSON.stringify(csrfToken)}},body:JSON.stringify({username:f.get('username'),password:f.get('password')})});if(r.ok){const d=await r.json();location.href=d.redirect||'/';}else document.querySelector('#error').textContent='Autentificare nereușită';});</script></body></html>`);
  });

  app.post<{ Body: { username?: string; password?: string } }>(
    "/auth/login",
    { onRequest: app.csrfProtection },
    async (request, reply) => {
      const username = request.body?.username ?? "";
      const password = request.body?.password ?? "";
      const result = await options.auth.authenticateOwner(username, password, {
        ip: request.ip,
      });
      if (!result.ok) {
        return reply
          .code(result.rateLimited === true ? 429 : 401)
          .send({ status: result.rateLimited === true ? "rate_limited" : "invalid" });
      }
      // Autentificatorul simplu (doar ownerul din env) nu întoarce `user`: contul e ownerul din env.
      // Se copiază exact cele patru câmpuri; nimic altceva nu ajunge în cookie.
      const source = result.user ?? {
        id: ENV_OWNER_ID,
        username: result.actor,
        role: "owner" as const,
        page: null,
      };
      request.session.set("crmUser", {
        id: source.id,
        username: source.username,
        role: source.role,
        page: source.page,
      });
      // Cheia `owner` (rutele vechi ale vânzătorului) rămâne numai pentru ownerul din env: rutele vechi
      // nu reverifică contul la fiecare cerere, deci un owner din `crm_users` dezactivat ar păstra-o
      // până expiră cookie-ul. O autentificare ulterioară cu alt cont, în același browser, o șterge.
      request.session.set("owner", source.id === ENV_OWNER_ID ? result.actor : undefined);
      // Ownerul din env merge la panoul vânzătorului AI (`/`); restul conturilor, la pagina de start CRM.
      return { status: "authenticated", redirect: source.id === ENV_OWNER_ID ? "/" : "/crm" };
    },
  );

  app.post(
    "/auth/logout",
    { onRequest: app.csrfProtection },
    async (request) => {
      request.session.delete();
      return { status: "logged_out" };
    },
  );
}
