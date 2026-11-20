/**
 * B05 pas 2: importul comenzilor din cele două CRM-uri (foaia `Precomenzi`) în Data Core.
 *
 *   npm run crm:import -- --crm skin|online|all --source sheets|csv [--csv <cale>] [--dry-run] [--report <director>]
 *   npm run crm:import -- --loop <secunde>
 *
 *   --crm        skin (CRM Trend Spot, seria S), online (Trend Spot CRM Diana, seria D) sau all.
 *   --source     sheets = Google Sheets API cu contul de serviciu (GOOGLE_SERVICE_ACCOUNT_FILE), numai citire;
 *                csv    = fișier local (pentru teste și repetiții).
 *   --csv        la `--source csv`: un fișier (un singur CRM) sau un director cu `skin.csv` și `online.csv`
 *                (obligatoriu pentru `--crm all`).
 *   --dry-run    nu scrie nimic în Data Core; raportează ce s-ar întâmpla.
 *   --report     directorul unde se scriu raportul JSON și cel Markdown; fără el, raportul Markdown se afișează.
 *   --loop       (minim 60, cel mult 86400) rulează importul `--crm all --source sheets` la fiecare atâtea secunde, până
 *                la SIGINT/SIGTERM. O rulare nu începe dacă precedenta e încă în curs (advisory lock PostgreSQL
 *                dedicat); o eroare la o rulare se jurnalizează și bucla continuă. După fiecare import, bucla reîncearcă
 *                scrierea în foaie a comenzilor din formular rămase în `retry` (CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID
 *                și GOOGLE_SERVICE_ACCOUNT_FILE); după 5 încercări eșuate comanda trece la operator. Apoi scrie în coloana
 *                `Statut` a foii statusurile schimbate din CRM (coada `crm_status_sheet_writes`, B05 pas 5), numai după ce
 *                verifică valoarea din foaie. Nu se combină cu --csv, --dry-run sau --report.
 *
 * Mediul: DATABASE_URL (baza în care se scrie). Importul pe date reale se face pe staging, după aprobarea
 * proprietarului. Fiecare foaie se citește și se validează înainte de orice scriere: un antet greșit oprește
 * totul fără nicio scriere. Rularea repetată sincronizează (ID nou = inserare sau legare de comanda AI din
 * `External key`, aceeași amprentă = sărit, amprentă diferită = actualizare). Nu se afișează date personale.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import type { Pool } from "pg";

import { loadConfig } from "../src/config.js";
import { retryFormSheetWrites, type RetryReport } from "../src/crm/crmFormSheetSync.js";
import { createCrmSheetWriterFromConfig, type CrmSheetWriter } from "../src/crm/crmSheetWriter.js";
import {
  createStatusSheetClientFromConfig,
  syncStatusWrites,
  type StatusSheetClient,
  type StatusSyncReport,
} from "../src/crm/crmStatusSheetSync.js";
import { createPool } from "../src/db/pool.js";
import {
  buildCrmImportReport,
  renderCrmImportReportMarkdown,
  type CrmImportReport,
} from "../src/import/crmImportReport.js";
import { importCrmSheet, type CrmImportResult } from "../src/import/crmSheetImport.js";
import {
  CRM_DEFINITIONS,
  CRM_KEYS,
  CrmSheetHeaderError,
  parseCrmSheet,
  type CrmKey,
  type CrmSheetParse,
} from "../src/import/crmSheetRows.js";
import {
  createCsvSource,
  createGoogleSheetsSource,
  type CrmSheetSource,
  type SheetsValuesReader,
} from "../src/import/crmSheetSource.js";

/** Eroare de utilizare sau de validare: mesajul e pentru om și nu conține date personale. */
export class CrmImportCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CrmImportCliError";
  }
}

export interface CrmImportDependencies {
  pool: Pool;
  /** Pentru `--source sheets`: calea fișierului cu cheia contului de serviciu. */
  googleServiceAccountFile?: string | undefined;
  /** Client Google deja construit (teste); înlocuiește citirea reală. */
  sheets?: SheetsValuesReader | undefined;
  /** Foile de citit în locul celor din `CRM_SPREADSHEETS` (CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID, dacă sunt setate). */
  spreadsheetIds?: Partial<Record<CrmKey, string | undefined>> | undefined;
  now?: () => Date;
}

export interface CrmImportRun {
  report: CrmImportReport;
  markdown: string;
  /** Fișierele scrise (gol dacă nu s-a cerut `--report`). */
  files: string[];
  results: CrmImportResult[];
}

function isCrmKey(value: string): value is CrmKey {
  return (CRM_KEYS as readonly string[]).includes(value);
}

async function createSource(
  kind: string,
  csv: string | undefined,
  deps: CrmImportDependencies,
): Promise<CrmSheetSource> {
  if (kind === "sheets") {
    if (csv !== undefined) throw new CrmImportCliError("--csv se folosește numai cu --source csv.");
    return createGoogleSheetsSource({
      credentialsFile: deps.googleServiceAccountFile,
      sheets: deps.sheets,
      spreadsheetIds: deps.spreadsheetIds,
    });
  }
  if (kind === "csv") {
    if (csv === undefined) throw new CrmImportCliError("--source csv cere --csv <fișier sau director>.");
    return createCsvSource(csv);
  }
  throw new CrmImportCliError("--source trebuie să fie sheets sau csv.");
}

function parseArguments(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        crm: { type: "string" },
        source: { type: "string" },
        csv: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        report: { type: "string" },
        loop: { type: "string" },
      },
    }).values;
  } catch (error) {
    throw new CrmImportCliError(`Argumente greșite: ${(error as Error).message}`);
  }
}

export async function runCrmImport(
  argv: string[],
  deps: CrmImportDependencies,
): Promise<CrmImportRun> {
  const values = parseArguments(argv);
  if (values.loop !== undefined) {
    throw new CrmImportCliError("--loop pornește bucla de import (runCrmImportLoop), nu o rulare singulară.");
  }
  const crmArgument = values.crm;
  if (crmArgument === undefined || (crmArgument !== "all" && !isCrmKey(crmArgument))) {
    throw new CrmImportCliError("--crm trebuie să fie skin, online sau all.");
  }
  const selected: CrmKey[] = crmArgument === "all" ? [...CRM_KEYS] : [crmArgument];
  if (values.source === undefined) {
    throw new CrmImportCliError("Lipsește --source (sheets sau csv).");
  }
  const dryRun = values["dry-run"] === true;
  const now = deps.now ?? (() => new Date());

  const source = await createSource(values.source, values.csv, deps);
  if (selected.length > 1 && !source.coversAllCrms) {
    throw new CrmImportCliError(
      "--crm all cu --source csv cere un director cu skin.csv și online.csv, nu un singur fișier.",
    );
  }

  // Faza 1: toate foile se citesc și se validează înainte de orice scriere.
  const parses: CrmSheetParse[] = [];
  for (const key of selected) {
    const sheetValues = await source.read(key);
    try {
      parses.push(parseCrmSheet(CRM_DEFINITIONS[key], sheetValues));
    } catch (error) {
      if (error instanceof CrmSheetHeaderError) throw new CrmImportCliError(error.message);
      throw error;
    }
  }

  // Faza 2: scrierea (sau simularea) pe CRM.
  const results: CrmImportResult[] = [];
  const runs: Array<{ parse: CrmSheetParse; result: CrmImportResult }> = [];
  for (const parse of parses) {
    const result = await importCrmSheet(deps.pool, parse, { dryRun });
    results.push(result);
    runs.push({ parse, result });
  }

  const generatedAt = now();
  const report = await buildCrmImportReport(deps.pool, {
    generatedAt,
    dryRun,
    sourceKind: source.kind,
    runs,
  });
  const markdown = renderCrmImportReportMarkdown(report);

  const files: string[] = [];
  if (values.report !== undefined) {
    const stamp = generatedAt.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const base = `crm-import-${selected.join("-")}-${stamp}${dryRun ? "-dry-run" : ""}`;
    await mkdir(values.report, { recursive: true });
    const jsonPath = join(values.report, `${base}.json`);
    const markdownPath = join(values.report, `${base}.md`);
    await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    await writeFile(markdownPath, markdown, "utf8");
    files.push(jsonPath, markdownPath);
  }
  return { report, markdown, files, results };
}

/* ------------------------------------------------------------------------------------------------
 * Bucla de import (--loop): importul repetat + reîncercarea scrierilor din formular
 * ---------------------------------------------------------------------------------------------- */

export const MIN_LOOP_SECONDS = 60;
export const MAX_LOOP_SECONDS = 86_400;

/** Cheia advisory lock-ului buclei: o singură rulare pe rând, între toate procesele care folosesc aceeași bază. */
export const LOOP_LOCK_KEY = "crm-import-loop";

export interface CrmImportLoopDependencies extends CrmImportDependencies {
  /** Foile în care se reîncearcă scrierea comenzilor din formular; fără el pasul de reîncercare se sare. */
  sheetWriter?: CrmSheetWriter | undefined;
  /** Foile în care se scriu statusurile schimbate din CRM (B05 pas 5); fără el schimbările rămân în coadă. */
  statusSheet?: StatusSheetClient | undefined;
  /** Oprește bucla (SIGINT/SIGTERM): termină runda în curs și iese. */
  signal?: AbortSignal | undefined;
  /** Așteptarea dintre runde; întreruptibilă prin `signal`. Se înlocuiește în teste. */
  sleep?: ((milliseconds: number, signal?: AbortSignal) => Promise<void>) | undefined;
  /** Rândurile de jurnal: informații (stdout) și erori (stderr). Fără date personale. */
  log?: ((line: string) => void) | undefined;
  logError?: ((line: string) => void) | undefined;
  /** Numai pentru teste: după atâtea runde bucla se oprește. */
  maxRounds?: number | undefined;
}

export interface CrmImportLoopSummary {
  rounds: number;
  /** Runde în care importul a rulat (chiar dacă a dat o eroare). */
  ran: number;
  /** Runde sărite pentru că precedenta era încă în curs (lock-ul era luat). */
  skipped: number;
  /** Runde în care importul sau reîncercarea a dat o eroare. */
  failed: number;
}

function parseLoopSeconds(value: string | undefined): number {
  const seconds = value !== undefined && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(seconds) || seconds < MIN_LOOP_SECONDS || seconds > MAX_LOOP_SECONDS) {
    throw new CrmImportCliError(
      `--loop cere un număr întreg de secunde între ${MIN_LOOP_SECONDS} și ${MAX_LOOP_SECONDS}.`,
    );
  }
  return seconds;
}

function sleepUnlessAborted(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const timer = setTimeout(done, milliseconds);
    function done(): void {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

function describeRetry(report: RetryReport): string {
  return `formular → foaie: încercări ${report.attempted}, scrise ${report.written}, rămase în reîncercare ${report.retry}, trecute la operator ${report.needsOperator}, lăsate pe loc ${report.skipped}`;
}

function describeStatusSync(report: StatusSyncReport): string {
  return `status → foaie: încercări ${report.attempted}, scrise ${report.written}, conflicte ${report.conflict}, rămase în reîncercare ${report.retry}, trecute la operator ${report.needsOperator}, lăsate pe loc ${report.skipped}`;
}

/**
 * Rulează importul `--crm all --source sheets` la fiecare `--loop` secunde, până la oprire. Fiecare rundă: ia lock-ul
 * advisory (dacă nu-l poate lua, o rundă precedentă e încă în curs și aceasta se sare), importă, apoi reîncearcă
 * scrierile din formular. O eroare într-o rundă se jurnalizează și bucla merge mai departe. Mesajele de eroare sunt
 * numai textul erorii: erorile PostgreSQL pot purta valori din rând în `detail`, care nu se afișează.
 */
export async function runCrmImportLoop(
  argv: string[],
  deps: CrmImportLoopDependencies,
): Promise<CrmImportLoopSummary> {
  const values = parseArguments(argv);
  const seconds = parseLoopSeconds(values.loop);
  if (values.csv !== undefined || values["dry-run"] === true || values.report !== undefined) {
    throw new CrmImportCliError(
      "--loop nu se combină cu --csv, --dry-run sau --report: rulează numai importul din Google Sheets.",
    );
  }
  if (values.crm !== undefined && values.crm !== "all") {
    throw new CrmImportCliError("--loop rulează importul pentru ambele CRM-uri: folosește --crm all sau nu pune --crm.");
  }
  if (values.source !== undefined && values.source !== "sheets") {
    throw new CrmImportCliError("--loop citește din Google Sheets: folosește --source sheets sau nu pune --source.");
  }

  const now = deps.now ?? (() => new Date());
  const stamp = (line: string): string => `[${now().toISOString()}] ${line}`;
  const log = deps.log ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const logError = deps.logError ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const sleep = deps.sleep ?? sleepUnlessAborted;
  const errorText = (error: unknown): string => (error instanceof Error ? error.message : "eroare necunoscută");
  const summary: CrmImportLoopSummary = { rounds: 0, ran: 0, skipped: 0, failed: 0 };

  if (deps.sheetWriter === undefined) {
    log(
      stamp(
        "reîncercarea scrierilor din formular e oprită: lipsesc CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID sau GOOGLE_SERVICE_ACCOUNT_FILE",
      ),
    );
  }
  if (deps.statusSheet === undefined) {
    log(
      stamp(
        "scrierea statusurilor în foaie e oprită: lipsesc CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID sau GOOGLE_SERVICE_ACCOUNT_FILE; schimbările de status rămân în coadă",
      ),
    );
  }

  async function round(): Promise<"ran" | "skipped" | "failed"> {
    const lock = await deps.pool.connect();
    let locked = false;
    try {
      const taken = await lock.query<{ locked: boolean }>("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [
        LOOP_LOCK_KEY,
      ]);
      locked = taken.rows[0]?.locked === true;
      if (!locked) {
        log(stamp("rularea precedentă e încă în curs; sar peste această rundă"));
        return "skipped";
      }
      let failed = false;
      try {
        const run = await runCrmImport(["--crm", "all", "--source", "sheets"], deps);
        const totals = run.report.totals;
        log(
          stamp(
            `import: importate ${totals.imported}, legate ${totals.linked}, actualizate ${totals.updated}, sărite ${totals.skipped}, respinse ${totals.rejected}, erori ${totals.errored}`,
          ),
        );
        // B05 pas 5: comenzile care și-au păstrat statusul din CRM (schimbarea așteaptă să fie scrisă în foaie).
        const kept = run.results.reduce((total, result) => total + result.statusKept, 0);
        if (kept > 0) {
          log(
            stamp(
              `import: status păstrat din CRM la ${kept} ${kept === 1 ? "comandă" : "comenzi"} (schimbarea așteaptă să fie scrisă în foaie)`,
            ),
          );
        }
      } catch (error) {
        failed = true;
        logError(stamp(`Eroare la import: ${errorText(error)}`));
      }
      // Scrierile din formular au altă cale decât citirea foilor: un import căzut nu le oprește.
      if (deps.sheetWriter !== undefined) {
        try {
          const retry = await retryFormSheetWrites(deps.pool, deps.sheetWriter);
          if (retry.attempted + retry.skipped > 0) log(stamp(describeRetry(retry)));
        } catch (error) {
          failed = true;
          logError(stamp(`Eroare la reîncercarea scrierilor din formular: ${errorText(error)}`));
        }
      }
      // Statusurile schimbate din CRM se scriu în coloana `Statut` numai după verificarea valorii din foaie (B05 pas 5).
      if (deps.statusSheet !== undefined) {
        try {
          const statusSync = await syncStatusWrites(deps.pool, deps.statusSheet);
          if (statusSync.attempted + statusSync.skipped > 0) log(stamp(describeStatusSync(statusSync)));
        } catch (error) {
          failed = true;
          logError(stamp(`Eroare la scrierea statusurilor în foaie: ${errorText(error)}`));
        }
      }
      return failed ? "failed" : "ran";
    } finally {
      if (locked) {
        try {
          await lock.query("SELECT pg_advisory_unlock(hashtext($1))", [LOOP_LOCK_KEY]);
        } catch {
          // Conexiunea s-a pierdut: lock-ul advisory de sesiune dispare odată cu ea.
        }
      }
      lock.release();
    }
  }

  while (deps.signal?.aborted !== true) {
    summary.rounds += 1;
    try {
      const outcome = await round();
      if (outcome === "skipped") {
        summary.skipped += 1;
      } else {
        summary.ran += 1;
        if (outcome === "failed") summary.failed += 1;
      }
    } catch (error) {
      summary.failed += 1;
      logError(stamp(`Eroare în rundă: ${errorText(error)}`));
    }
    if (deps.maxRounds !== undefined && summary.rounds >= deps.maxRounds) break;
    await sleep(seconds * 1000, deps.signal);
  }
  return summary;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let pool: Pool | undefined;
  try {
    const config = loadConfig(process.env);
    pool = createPool(config.databaseUrl);
    const argv = process.argv.slice(2);
    const dependencies: CrmImportDependencies = {
      pool,
      googleServiceAccountFile: config.googleServiceAccountFile,
      spreadsheetIds: { skin: config.crmSkinSheetId, online: config.crmOnlineSheetId },
    };
    if (argv.some((argument) => argument === "--loop" || argument.startsWith("--loop="))) {
      const stop = new AbortController();
      process.once("SIGINT", () => stop.abort());
      process.once("SIGTERM", () => stop.abort());
      const writer = createCrmSheetWriterFromConfig(config);
      const statusSheet = createStatusSheetClientFromConfig(config);
      const summary = await runCrmImportLoop(argv, {
        ...dependencies,
        // Reîncercarea scrierilor are sens numai cu cel puțin o foaie configurată.
        sheetWriter: writer.isConfigured("Skin Look") || writer.isConfigured("Online") ? writer : undefined,
        // La fel scrierea statusurilor: numai foile din CRM_SKIN_SHEET_ID / CRM_ONLINE_SHEET_ID, niciodată foile reale implicite.
        statusSheet: statusSheet.isConfigured("Skin Look") || statusSheet.isConfigured("Online") ? statusSheet : undefined,
        signal: stop.signal,
      });
      process.stdout.write(
        `Bucla s-a oprit: ${summary.rounds} runde, ${summary.ran} rulate, ${summary.skipped} sărite, ${summary.failed} cu erori\n`,
      );
    } else {
      const run = await runCrmImport(argv, dependencies);
      if (run.files.length > 0) {
        const totals = run.report.totals;
        process.stdout.write(
          `${run.report.dryRun ? "DRY-RUN: " : ""}importate ${totals.imported}, legate de comenzi existente ${totals.linked}, actualizate ${totals.updated}, sărite ${totals.skipped}, respinse ${totals.rejected}, erori ${totals.errored}\n`,
        );
        for (const file of run.files) process.stdout.write(`Raport scris: ${file}\n`);
      } else {
        process.stdout.write(run.markdown);
      }
      // Erorile la scriere nu opresc restul comenzilor, dar rularea nu se consideră curată.
      if (run.report.totals.errored > 0) process.exitCode = 2;
    }
  } catch (error) {
    // Numai mesajul: erorile PostgreSQL pot purta în `detail` valorile rândului respins.
    process.stderr.write(
      `${error instanceof CrmImportCliError ? error.message : `Eroare: ${(error as Error).message}`}\n`,
    );
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}
