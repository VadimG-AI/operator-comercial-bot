import argon2 from "argon2";
import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  MAX_PASSWORD_LENGTH,
  MAX_USERNAME_LENGTH,
  createAttemptWindow,
  createOwnerAuthenticator,
} from "../../src/dashboard/auth.js";

vi.mock("argon2", () => ({ default: { verify: vi.fn() } }));

const verify = vi.mocked(argon2.verify);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function authenticator(overrides: Partial<Parameters<typeof createOwnerAuthenticator>[0]> = {}) {
  return createOwnerAuthenticator({
    username: "owner",
    passwordHash: "hash",
    maxFailures: 100,
    maxFailuresPerIp: 100,
    maxGlobalAttempts: 100,
    ...overrides,
  });
}

const FAILED = { ok: false } as const;
const LIMITED = { ok: false, rateLimited: true } as const;
const LOGGED_IN = { ok: true, actor: "owner" } as const;

beforeEach(() => {
  verify.mockReset();
  verify.mockImplementation(async (_digest, plain) => plain === "correct-password");
});

describe("owner login: counter is atomic", () => {
  test("two parallel wrong logins count as two, before argon2 answers", async () => {
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    verify.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const auth = authenticator({ maxFailures: 2 });

    const a = auth.authenticateOwner("owner", "wrong-1", { ip: "203.0.113.1" });
    const b = auth.authenticateOwner("owner", "wrong-2", { ip: "203.0.113.1" });

    // Ambele sunt încă în argon2.verify, dar contorul e deja la 2: a treia cerere se oprește imediat.
    await expect(
      auth.authenticateOwner("owner", "correct-password", { ip: "203.0.113.1" }),
    ).resolves.toEqual(LIMITED);
    expect(verify).toHaveBeenCalledTimes(2);

    first.resolve(false);
    second.resolve(false);
    await expect(a).resolves.toEqual(FAILED);
    await expect(b).resolves.toEqual(FAILED);

    // Rămân 2 eșecuri numărate (nu 1, ca înainte), deci parola corectă e tot blocată.
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  test("a parallel burst from one IP never runs more argon2 checks than the IP limit", async () => {
    const gate = deferred<boolean>();
    verify.mockReturnValue(gate.promise);
    const auth = authenticator({ maxFailuresPerIp: 3 });

    const burst = Array.from({ length: 20 }, (_, index) =>
      auth.authenticateOwner(`user-${index}`, "wrong", { ip: "203.0.113.2" }),
    );
    expect(verify).toHaveBeenCalledTimes(3);

    gate.resolve(false);
    const results = await Promise.all(burst);
    expect(results.filter((result) => result.ok === false && result.rateLimited === true)).toHaveLength(17);
    expect(results.filter((result) => result.ok === false && result.rateLimited !== true)).toHaveLength(3);
  });
});

describe("owner login: limits", () => {
  test("per-username limit keeps the existing behaviour and responses", async () => {
    const auth = authenticator({ maxFailures: 3 });

    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
    // alt username, fără IP: nu e afectat de blocarea lui „owner”
    await expect(auth.authenticateOwner("someone-else", "wrong")).resolves.toEqual(FAILED);
  });

  test("an IP is blocked after the threshold, whatever the username or password", async () => {
    const auth = authenticator({ maxFailuresPerIp: 3 });

    for (const username of ["a", "b", "c"]) {
      await expect(
        auth.authenticateOwner(username, "wrong", { ip: "203.0.113.9" }),
      ).resolves.toEqual(FAILED);
    }
    await expect(
      auth.authenticateOwner("owner", "correct-password", { ip: "203.0.113.9" }),
    ).resolves.toEqual(LIMITED);
    expect(verify).toHaveBeenCalledTimes(3);

    // Alt IP: neatins.
    await expect(
      auth.authenticateOwner("owner", "correct-password", { ip: "203.0.113.10" }),
    ).resolves.toEqual(LOGGED_IN);
  });

  test("a missing IP falls back to one shared key instead of skipping the limit", async () => {
    const auth = authenticator({ maxFailuresPerIp: 2 });

    await expect(auth.authenticateOwner("a", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("b", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
  });

  test("the global limit stops every attempt, from any IP and any username", async () => {
    const auth = authenticator({ maxGlobalAttempts: 4 });

    for (let index = 0; index < 4; index += 1) {
      await expect(
        auth.authenticateOwner(`user-${index}`, "wrong", { ip: `203.0.113.${index + 20}` }),
      ).resolves.toEqual(FAILED);
    }
    await expect(
      auth.authenticateOwner("owner", "correct-password", { ip: "198.51.100.77" }),
    ).resolves.toEqual(LIMITED);
    expect(verify).toHaveBeenCalledTimes(4);
  });

  test("a successful login resets the counters of that username and IP", async () => {
    const auth = authenticator({ maxFailures: 3, maxFailuresPerIp: 3 });
    const context = { ip: "203.0.113.30" };

    await expect(auth.authenticateOwner("owner", "wrong", context)).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "wrong", context)).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "correct-password", context)).resolves.toEqual(LOGGED_IN);

    // Contoarele sunt la zero: urmează iar 3 încercări, abia a patra e blocată.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(auth.authenticateOwner("owner", "wrong", context)).resolves.toEqual(FAILED);
    }
    await expect(auth.authenticateOwner("owner", "wrong", context)).resolves.toEqual(LIMITED);
  });

  test("limits expire with the window, and blocked attempts do not extend the block", async () => {
    let time = 0;
    const auth = authenticator({ maxFailures: 1, windowMs: 1_000, now: () => time });

    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual(FAILED);
    time = 500;
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
    time = 999;
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
    time = 1_000;
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LOGGED_IN);
  });
});

describe("owner login: input validation before argon2", () => {
  test("a username over the limit is rejected without argon2", async () => {
    const auth = authenticator();

    await expect(
      auth.authenticateOwner("u".repeat(MAX_USERNAME_LENGTH + 1), "correct-password"),
    ).resolves.toEqual(FAILED);
    expect(verify).not.toHaveBeenCalled();
  });

  test("a password over the limit is rejected without argon2", async () => {
    const auth = authenticator();

    await expect(
      auth.authenticateOwner("owner", "p".repeat(MAX_PASSWORD_LENGTH + 1)),
    ).resolves.toEqual(FAILED);
    expect(verify).not.toHaveBeenCalled();
  });

  test("values exactly at the limit still reach argon2", async () => {
    const auth = authenticator();

    await expect(
      auth.authenticateOwner("u".repeat(MAX_USERNAME_LENGTH), "p".repeat(MAX_PASSWORD_LENGTH)),
    ).resolves.toEqual(FAILED);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  test("non-string values are rejected without argon2", async () => {
    const auth = authenticator();

    await expect(auth.authenticateOwner(123 as never, "x")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", { toString: () => "x" } as never)).resolves.toEqual(FAILED);
    expect(verify).not.toHaveBeenCalled();
  });

  test("oversized input still counts against the IP, but never becomes a per-username key", async () => {
    const auth = authenticator({ maxFailures: 1, maxFailuresPerIp: 3 });
    const context = { ip: "203.0.113.40" };
    const huge = "u".repeat(MAX_USERNAME_LENGTH + 1);

    // Același username uriaș de două ori: dacă ar fi cheie per username, a doua ar fi blocată (maxFailures = 1).
    await expect(auth.authenticateOwner(huge, "x", context)).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner(huge, "x", context)).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner(huge, "x", context)).resolves.toEqual(FAILED);
    // Dar IP-ul a atins pragul de 3, deci și o încercare corectă de la el e blocată.
    await expect(auth.authenticateOwner("owner", "correct-password", context)).resolves.toEqual(LIMITED);
    expect(verify).not.toHaveBeenCalled();
  });
});

describe("owner login: bounded memory", () => {
  test("the attempt window drops expired keys on prune", () => {
    const window = createAttemptWindow({ windowMs: 1_000, maxKeys: 10 });
    window.add("a", 0);
    window.add("b", 500);
    expect(window.size()).toBe(2);

    window.prune(999);
    expect(window.size()).toBe(2);
    window.prune(1_000);
    expect(window.size()).toBe(1);
    expect(window.count("b", 1_000)).toBe(1);
    window.prune(1_500);
    expect(window.size()).toBe(0);
  });

  test("the attempt window never holds more than maxKeys keys and drops the least recent one", () => {
    const window = createAttemptWindow({ windowMs: 1_000, maxKeys: 3 });
    window.add("a", 1);
    window.add("b", 2);
    window.add("c", 3);
    window.add("a", 4);
    window.add("d", 5);

    expect(window.size()).toBe(3);
    expect(window.count("b", 5)).toBe(0);
    expect(window.count("a", 5)).toBe(2);
    expect(window.count("c", 5)).toBe(1);
    expect(window.count("d", 5)).toBe(1);

    for (let index = 0; index < 500; index += 1) window.add(`key-${index}`, 10);
    expect(window.size()).toBe(3);
  });

  test("the authenticator forgets the least recent username past the cap", async () => {
    const auth = authenticator({ maxFailures: 1, maxTrackedKeys: 2 });

    await expect(auth.authenticateOwner("owner", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LIMITED);
    await expect(auth.authenticateOwner("x1", "wrong")).resolves.toEqual(FAILED);
    await expect(auth.authenticateOwner("x2", "wrong")).resolves.toEqual(FAILED);
    // „owner” a fost scos din hartă (plafon 2): memoria rămâne mărginită.
    await expect(auth.authenticateOwner("owner", "correct-password")).resolves.toEqual(LOGGED_IN);
  });
});
