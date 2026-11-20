import argon2 from "argon2";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";

import { createOwnerAuthenticator } from "../../src/dashboard/auth.js";
import { registerAuthRoutes } from "../../src/http/routes/auth.js";

describe("owner authentication", () => {
  test("rate-limits repeated invalid logins", async () => {
    const auth = createOwnerAuthenticator({
      username: "owner",
      passwordHash: await argon2.hash("correct-password"),
      maxFailures: 3,
      windowMs: 15 * 60_000,
    });

    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual({ ok: false });
    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual({ ok: false });
    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual({ ok: false });
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual({
      ok: false,
      rateLimited: true,
    });
  });

  test("sets a hardened production session cookie after CSRF-protected login", async () => {
    const app = Fastify();
    const auth = createOwnerAuthenticator({
      username: "owner",
      passwordHash: await argon2.hash("correct-password"),
    });
    await registerAuthRoutes(app, {
      auth,
      sessionSecret: "0123456789abcdef0123456789abcdef0123456789abcdef",
      sessionSalt: "skin-look-test!!",
      production: true,
    });

    const csrf = await app.inject({ method: "GET", url: "/auth/csrf" });
    const csrfCookie = String(csrf.headers["set-cookie"]).split(";", 1)[0]!;
    const token = csrf.json<{ csrfToken: string }>().csrfToken;
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: {
        "x-csrf-token": token,
        cookie: csrfCookie,
      },
      payload: { username: "owner", password: "correct-password" },
    });

    expect(login.statusCode).toBe(200);
    expect(login.headers["set-cookie"]).toEqual(
      expect.stringContaining("HttpOnly"),
    );
    expect(login.headers["set-cookie"]).toEqual(
      expect.stringContaining("Secure"),
    );
    expect(login.headers["set-cookie"]).toEqual(
      expect.stringContaining("SameSite=Strict"),
    );
    await app.close();
  });
});
