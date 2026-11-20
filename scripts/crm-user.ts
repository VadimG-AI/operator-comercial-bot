/**
 * Administrarea conturilor CRM din linia de comandă (B05, pasul 1): pentru setarea conturilor reale
 * pe server de către proprietar. Parola se citește DOAR din stdin (niciodată din argumente, ca să
 * nu ajungă în istoricul shell-ului sau în lista de procese) și nu se afișează nicăieri.
 *
 *   # local (dev):
 *   read -rs PAROLA; printf '%s' "$PAROLA" | npm run crm:user -- create \
 *     --username Operator --name "Operator" --role caller
 *   # pe server (imaginea compilată; DATABASE_URL e deja în mediul containerului):
 *   printf '%s' "$PAROLA" | docker exec -i <container-api> node dist/scripts/crm-user.js create ...
 *
 *   create        --username <nume> --name <nume afișat> --role <rol> [--page "Skin Look"|Online]   (parola din stdin)
 *   set-password  --username <nume>                                                                (parola din stdin)
 *   deactivate    --username <nume>
 *   activate      --username <nume>
 *
 * Rolurile: owner, operator (cere --page), caller, logistics, content, accounting.
 * Fiecare modificare se scrie și în `audit_log` (actor: `crm-user-cli`), fără parolă și fără hash.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { loadConfig } from "../src/config.js";
import {
  CRM_ROLES,
  CRM_USERNAME_PATTERN,
  isCrmPage,
  isCrmRole,
  normalizeCrmUsername,
} from "../src/crm/permissions.js";
import {
  CRM_DISPLAY_NAME_MAX_LENGTH,
  CRM_PASSWORD_MIN_LENGTH,
  CrmUserError,
  createCrmUserRepository,
  isValidCrmPassword,
  type CrmActor,
  type CrmUser,
  type CrmUserRepository,
} from "../src/db/crmUserRepository.js";
import { createPool } from "../src/db/pool.js";

const CLI_ACTOR: CrmActor = { type: "system", id: "crm-user-cli" };

/** Eroare de utilizare: mesajul e pentru om și nu conține parole. */
export class CrmUserCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrmUserCliError";
  }
}

export type CrmUserCommandDependencies = {
  users: CrmUserRepository;
  /** Citește parola (stdin la rulare normală). Se cere numai de comenzile care o folosesc. */
  readPassword: () => Promise<string>;
};

function describeUser(user: CrmUser) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    page: user.page,
    active: user.active,
  };
}

async function readPasswordFrom(
  deps: CrmUserCommandDependencies,
): Promise<string> {
  const password = await deps.readPassword();
  if (!isValidCrmPassword(password)) {
    throw new CrmUserCliError(
      `Parola nu e validă: minim ${CRM_PASSWORD_MIN_LENGTH} caractere (maxim 200). Nu am schimbat nimic.`,
    );
  }
  return password;
}

async function findByUsername(users: CrmUserRepository, username: string): Promise<CrmUser> {
  // Include și conturile dezactivate (pentru `activate`); tabela e mică.
  const found = (await users.listUsers()).find((user) => user.username === username);
  if (found === undefined) throw new CrmUserCliError(`Contul „${username}” nu există.`);
  return found;
}

/** Execută o comandă și întoarce rezultatul de afișat (fără parolă, fără hash). */
export async function runCrmUserCommand(
  argv: string[],
  deps: CrmUserCommandDependencies,
): Promise<Record<string, unknown>> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        username: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
        page: { type: "string" },
      },
    });
  } catch (error) {
    throw new CrmUserCliError(`Argumente greșite: ${(error as Error).message}`);
  }
  const [command, ...extra] = parsed.positionals;
  if (extra.length > 0) throw new CrmUserCliError("Prea multe argumente.");
  const { values } = parsed;

  const rawUsername = values.username;
  if (rawUsername === undefined) throw new CrmUserCliError("Lipsește --username.");
  const username = normalizeCrmUsername(rawUsername);
  if (!CRM_USERNAME_PATTERN.test(username)) {
    throw new CrmUserCliError(
      "Nume de cont invalid: 3–50 caractere, litere mici, cifre, punct, underscore sau cratimă.",
    );
  }

  if (command === "create") {
    const displayName = values.name?.trim() ?? "";
    if (displayName === "" || displayName.length > CRM_DISPLAY_NAME_MAX_LENGTH) {
      throw new CrmUserCliError(`--name e obligatoriu (maxim ${CRM_DISPLAY_NAME_MAX_LENGTH} caractere).`);
    }
    const role = values.role;
    if (!isCrmRole(role)) {
      throw new CrmUserCliError(`--role trebuie să fie unul dintre: ${CRM_ROLES.join(", ")}.`);
    }
    const page = values.page ?? null;
    if (role === "operator" ? !isCrmPage(page) : page !== null) {
      throw new CrmUserCliError(
        "Operatorul cere --page \"Skin Look\" sau --page Online; celelalte roluri nu au pagină.",
      );
    }
    const password = await readPasswordFrom(deps);
    try {
      const user = await deps.users.createUser(
        { username, displayName, role, page: isCrmPage(page) ? page : null, password },
        CLI_ACTOR,
      );
      return { ok: true, action: "created", user: describeUser(user) };
    } catch (error) {
      if (error instanceof CrmUserError && error.code === "username_taken") {
        throw new CrmUserCliError(`Contul „${username}” există deja. Nu am schimbat nimic.`);
      }
      throw error;
    }
  }

  if (command === "set-password") {
    const target = await findByUsername(deps.users, username);
    const password = await readPasswordFrom(deps);
    await deps.users.setPassword(target.id, password, CLI_ACTOR);
    return { ok: true, action: "password_changed", user: describeUser(target) };
  }

  if (command === "deactivate" || command === "activate") {
    const target = await findByUsername(deps.users, username);
    const changed = await deps.users.setActive(target.id, command === "activate", CLI_ACTOR);
    return {
      ok: true,
      action: command === "activate" ? "activated" : "deactivated",
      user: describeUser(changed ?? target),
    };
  }

  throw new CrmUserCliError(
    "Comandă necunoscută. Folosește: create, set-password, deactivate sau activate.",
  );
}

async function readPasswordFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CrmUserCliError(
      "Parola se citește din stdin, nu din terminalul interactiv. Exemplu: printf '%s' \"$PAROLA\" | ...",
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8").replace(/[\r\n]+$/, "");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    const result = await runCrmUserCommand(process.argv.slice(2), {
      users: createCrmUserRepository(pool),
      readPassword: readPasswordFromStdin,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    // Numai mesajul: erorile PostgreSQL pot purta în `detail` valorile rândului respins.
    process.stderr.write(
      `${error instanceof CrmUserCliError ? error.message : `Eroare: ${(error as Error).message}`}\n`,
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
