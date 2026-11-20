import argon2 from "argon2";
import { describe, expect, test, vi } from "vitest";

import { createOwnerAuthenticator, type OwnerAuthenticator } from "../../src/dashboard/auth.js";
import { buildApp } from "../../src/http/app.js";

const CADDY = "172.18.0.3";

function buildDashboardApp(auth: OwnerAuthenticator) {
  return buildApp({
    readiness: async () => true,
    dashboard: {
      auth,
      sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
      sessionSalt: "skin-look-test!!",
      production: false,
      views: {},
      switches: {},
      conversations: {},
      orderApprovals: {},
    } as never,
  });
}

async function csrfSession(app: ReturnType<typeof buildApp>) {
  const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
  return {
    cookie: String(csrf.headers["set-cookie"]).split(";", 1)[0]!,
    token: csrf.json<{ csrfToken: string }>().csrfToken,
  };
}

describe("client IP behind Caddy", () => {
  test("request.ip trusts X-Forwarded-For only when the direct peer is a private address", async () => {
    const app = buildApp({ readiness: async () => true });
    app.get("/__ip", async (request) => ({ ip: request.ip }));

    const viaCaddy = await app.inject({
      method: "GET",
      url: "/__ip",
      remoteAddress: CADDY,
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(viaCaddy.json()).toEqual({ ip: "203.0.113.7" });

    // Un prefix trimis de client nu înlocuiește adresa adăugată de proxy.
    const forgedPrefix = await app.inject({
      method: "GET",
      url: "/__ip",
      remoteAddress: CADDY,
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.7" },
    });
    expect(forgedPrefix.json()).toEqual({ ip: "203.0.113.7" });

    // Conexiune directă de la o adresă publică: antetul se ignoră.
    const direct = await app.inject({
      method: "GET",
      url: "/__ip",
      remoteAddress: "198.51.100.9",
      headers: { "x-forwarded-for": "203.0.113.7" },
    });
    expect(direct.json()).toEqual({ ip: "198.51.100.9" });

    const noHeader = await app.inject({ method: "GET", url: "/__ip", remoteAddress: CADDY });
    expect(noHeader.json()).toEqual({ ip: CADDY });
    await app.close();
  });

  test("login passes the client IP to the authenticator and keeps the 401 and 429 responses", async () => {
    const authenticateOwner = vi
      .fn<OwnerAuthenticator["authenticateOwner"]>()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: false, rateLimited: true });
    const app = buildDashboardApp({ authenticateOwner });
    const { cookie, token } = await csrfSession(app);
    const login = () =>
      app.inject({
        method: "POST",
        url: "/auth/login",
        remoteAddress: CADDY,
        headers: { cookie, "x-csrf-token": token, "x-forwarded-for": "203.0.113.44" },
        payload: { username: "owner", password: "wrong" },
      });

    const invalid = await login();
    expect(invalid.statusCode).toBe(401);
    expect(invalid.json()).toEqual({ status: "invalid" });
    const limited = await login();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ status: "rate_limited" });
    expect(authenticateOwner).toHaveBeenNthCalledWith(1, "owner", "wrong", { ip: "203.0.113.44" });
    expect(authenticateOwner).toHaveBeenNthCalledWith(2, "owner", "wrong", { ip: "203.0.113.44" });
    await app.close();
  });

  test("the IP limit blocks one client behind the proxy and leaves the others alone", async () => {
    const auth = createOwnerAuthenticator({
      username: "owner",
      passwordHash: await argon2.hash("correct-password", {
        memoryCost: 1024,
        timeCost: 2,
        parallelism: 1,
      }),
      maxFailures: 100,
      maxFailuresPerIp: 3,
      maxGlobalAttempts: 100,
    });
    const app = buildDashboardApp(auth);
    const { cookie, token } = await csrfSession(app);
    const login = (clientIp: string, password: string) =>
      app.inject({
        method: "POST",
        url: "/auth/login",
        remoteAddress: CADDY,
        headers: { cookie, "x-csrf-token": token, "x-forwarded-for": clientIp },
        payload: { username: "owner", password },
      });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await login("203.0.113.50", "wrong")).statusCode).toBe(401);
    }
    const blocked = await login("203.0.113.50", "correct-password");
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toEqual({ status: "rate_limited" });

    const other = await login("203.0.113.51", "correct-password");
    expect(other.statusCode).toBe(200);
    expect(other.json()).toEqual({ status: "authenticated", redirect: "/" });
    await app.close();
  });
});
