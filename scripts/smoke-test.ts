import { pathToFileURL } from "node:url";

export type SmokeReport = { ok: boolean; errors: string[] };
type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export async function runSmokeTest(
  baseUrl: string,
  expectedEnvironment: string,
  fetcher: FetchLike = fetch,
): Promise<SmokeReport> {
  const errors: string[] = [];
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return { ok: false, errors: ["Base URL is invalid"] };
  }
  if (base.protocol !== "https:") return { ok: false, errors: ["Base URL must use HTTPS"] };

  const ready = await fetcher(new URL("/health/ready", base), { redirect: "manual" });
  if (ready.status !== 200) errors.push("Dependencies are not ready");
  else {
    const payload = (await ready.json()) as {
      status?: string;
      environment?: string;
      switches?: Record<string, boolean>;
    };
    if (payload.status !== "ready") errors.push("Ready status is missing");
    if (payload.environment !== expectedEnvironment) errors.push("Environment marker mismatch");
    if (payload.switches?.AI_RASPUNDE !== false) errors.push("AI_RASPUNDE must be false");
    if (payload.switches?.AI_INREGISTREAZA_COMENZI !== false) {
      errors.push("AI_INREGISTREAZA_COMENZI must be false");
    }
  }

  const dashboard = await fetcher(new URL("/", base), { redirect: "manual" });
  if (dashboard.status !== 302 || dashboard.headers.get("location") !== "/auth/login") {
    errors.push("Dashboard does not redirect unauthenticated users to login");
  }
  return { ok: errors.length === 0, errors };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [baseUrl, environment] = process.argv.slice(2);
  if (baseUrl === undefined || environment === undefined) {
    throw new Error("Usage: smoke-test <base-url> <expected-environment>");
  }
  const report = await runSmokeTest(baseUrl, environment);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.ok) process.exitCode = 1;
}
