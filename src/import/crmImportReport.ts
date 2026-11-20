/**
 * B05 pas 2: raportul de control al importului, fără date personale (doar ID-uri, numere de rând,
 * coduri și sume). Pe CRM × lună: ce spune foaia față de ce e în Data Core, și diferențele.
 *
 * „Foaia” din tabel = comenzile acceptate la import (cele respinse nu pot fi importate și sunt listate
 * separat, cu motivul). Citirea din baza de date e numai SELECT, deci raportul nu schimbă nimic.
 */
import type { Pool } from "pg";

import type { CrmImportResult } from "./crmSheetImport.js";
import type { CrmKey, CrmOrder, CrmRejection, CrmSheetParse } from "./crmSheetRows.js";

export interface CrmMonthSheet {
  orders: number;
  rows: number;
  /** Σ (Nr. buc × Pret) din foaie. */
  sumQtyPrice: number;
  /** Σ `suma` din foaie (celulă lipsă = 0). */
  sumSuma: number;
}

export interface CrmMonthDb {
  orders: number;
  lines: number;
  /** Σ `order_lines.quantity × unit_price`. */
  sumQtyPrice: number;
  /** Σ `orders.total_amount`. */
  totalAmount: number;
}

export interface CrmMonthDiff {
  orders: number;
  rows: number;
  sumQtyPrice: number;
  /** Σ `suma` din foaie − Σ `orders.total_amount`; se explică prin lista „suma ≠ buc × preț”. */
  suma: number;
}

export interface CrmMonthReport {
  month: string;
  sheet: CrmMonthSheet;
  db: CrmMonthDb;
  diff: CrmMonthDiff;
}

export interface CrmSumaMismatch {
  id: string;
  month: string;
  rowNumbers: number[];
  sumQtyPrice: number;
  suma: number;
}

export interface CrmReportSection {
  crm: CrmKey;
  source: string;
  page: string;
  sheet: { dataRows: number; blankRows: number; orders: number };
  counts: {
    imported: number;
    /** Rânduri CRM legate de o comandă existentă (comanda AI), fără comandă nouă. */
    linked: number;
    updated: number;
    skipped: number;
    rejected: number;
    errored: number;
    /** B05 pas 5: comenzi care și-au păstrat statusul din CRM (schimbarea așteaptă să fie scrisă în foaie). */
    statusKept: number;
  };
  rowsWithoutId: number[];
  rejections: CrmRejection[];
  errors: Array<{ id: string; code: string }>;
  missingInSource: string[];
  exceptionCounts: Record<string, number>;
  sumaMismatches: CrmSumaMismatch[];
  /** ID-uri care apar de mai multe ori în Data Core pentru același CRM; trebuie să fie niciunul. */
  duplicateIds: string[];
  months: CrmMonthReport[];
}

export interface CrmImportReport {
  generatedAt: string;
  dryRun: boolean;
  sourceKind: string;
  totals: {
    imported: number;
    linked: number;
    updated: number;
    skipped: number;
    rejected: number;
    errored: number;
    rowsWithoutId: number;
    missingInSource: number;
    duplicateIds: number;
  };
  crms: CrmReportSection[];
}

export interface CrmImportReportInput {
  generatedAt: Date;
  dryRun: boolean;
  sourceKind: string;
  runs: ReadonlyArray<{ parse: CrmSheetParse; result: CrmImportResult }>;
}

type SheetCents = { orders: number; rows: number; qtyPrice: number; suma: number };
type DbCents = { orders: number; lines: number; qtyPrice: number; total: number };

const toAmount = (cents: number): number => Math.round(cents) / 100;

function aggregateSheet(orders: readonly CrmOrder[]): Map<string, SheetCents> {
  const months = new Map<string, SheetCents>();
  for (const order of orders) {
    const entry = months.get(order.month) ?? { orders: 0, rows: 0, qtyPrice: 0, suma: 0 };
    entry.orders += 1;
    entry.rows += order.lines.length;
    for (const line of order.lines) {
      entry.qtyPrice += line.quantity * line.unitPriceCents;
      entry.suma += line.sumaCents ?? 0;
    }
    months.set(order.month, entry);
  }
  return months;
}

/** Comenzile unde vreun rând are `suma` diferită de Nr. buc × Pret (celula lipsă = 0). */
export function findSumaMismatches(orders: readonly CrmOrder[]): CrmSumaMismatch[] {
  const mismatches: CrmSumaMismatch[] = [];
  for (const order of orders) {
    const differing = order.lines.filter(
      (line) => (line.sumaCents ?? 0) !== line.quantity * line.unitPriceCents,
    );
    if (differing.length === 0) continue;
    mismatches.push({
      id: order.id,
      month: order.month,
      rowNumbers: differing.map((line) => line.rowNumber),
      sumQtyPrice: toAmount(
        order.lines.reduce((sum, line) => sum + line.quantity * line.unitPriceCents, 0),
      ),
      suma: toAmount(order.lines.reduce((sum, line) => sum + (line.sumaCents ?? 0), 0)),
    });
  }
  return mismatches;
}

/**
 * Comenzile CRM din Data Core, luate prin `legacy_import_records`: așa intră și comenzile AI legate de un ID CRM
 * (au alt `orders.source`), nu numai cele create de import.
 */
async function readDbMonths(pool: Pool, source: string): Promise<Map<string, DbCents>> {
  const result = await pool.query<{
    month: string;
    orders: number;
    lines: number;
    lines_cents: string;
    total_cents: string;
  }>(
    `WITH per_order AS (
       SELECT o.id,
              to_char(o.occurred_at AT TIME ZONE 'Europe/Chisinau', 'YYYY-MM') AS month,
              o.total_amount,
              (SELECT count(*) FROM order_lines AS line WHERE line.order_id = o.id) AS lines,
              (SELECT COALESCE(sum(line.quantity * line.unit_price), 0)
                 FROM order_lines AS line WHERE line.order_id = o.id) AS lines_amount
       FROM legacy_import_records AS record
       JOIN orders AS o ON o.id = record.order_id
       WHERE record.source = $1
     )
     SELECT month,
            count(*)::int AS orders,
            COALESCE(sum(lines), 0)::int AS lines,
            round(COALESCE(sum(lines_amount), 0) * 100)::bigint AS lines_cents,
            round(COALESCE(sum(total_amount), 0) * 100)::bigint AS total_cents
     FROM per_order
     GROUP BY month
     ORDER BY month`,
    [source],
  );
  return new Map(
    result.rows.map((row) => [
      row.month,
      {
        orders: row.orders,
        lines: row.lines,
        qtyPrice: Number(row.lines_cents),
        total: Number(row.total_cents),
      },
    ]),
  );
}

async function readDuplicateIds(pool: Pool, source: string): Promise<string[]> {
  const result = await pool.query<{ id: string }>(
    `SELECT source_order_id AS id FROM orders
     WHERE source = $1 AND source_order_id IS NOT NULL
     GROUP BY source_order_id HAVING count(*) > 1
     UNION
     SELECT source_order_id AS id FROM legacy_import_records
     WHERE source = $1
     GROUP BY source_order_id HAVING count(*) > 1
     ORDER BY id`,
    [source],
  );
  return result.rows.map((row) => row.id);
}

async function buildSection(
  pool: Pool,
  parse: CrmSheetParse,
  result: CrmImportResult,
): Promise<CrmReportSection> {
  const sheetMonths = aggregateSheet(parse.orders);
  const dbMonths = await readDbMonths(pool, parse.crm.source);
  const monthKeys = [...new Set([...sheetMonths.keys(), ...dbMonths.keys()])].sort();
  const months = monthKeys.map((month): CrmMonthReport => {
    const sheet = sheetMonths.get(month) ?? { orders: 0, rows: 0, qtyPrice: 0, suma: 0 };
    const db = dbMonths.get(month) ?? { orders: 0, lines: 0, qtyPrice: 0, total: 0 };
    return {
      month,
      sheet: {
        orders: sheet.orders,
        rows: sheet.rows,
        sumQtyPrice: toAmount(sheet.qtyPrice),
        sumSuma: toAmount(sheet.suma),
      },
      db: {
        orders: db.orders,
        lines: db.lines,
        sumQtyPrice: toAmount(db.qtyPrice),
        totalAmount: toAmount(db.total),
      },
      diff: {
        orders: sheet.orders - db.orders,
        rows: sheet.rows - db.lines,
        sumQtyPrice: toAmount(sheet.qtyPrice - db.qtyPrice),
        suma: toAmount(sheet.suma - db.total),
      },
    };
  });

  return {
    crm: parse.crm.key,
    source: parse.crm.source,
    page: parse.crm.page,
    sheet: {
      dataRows: parse.dataRows,
      blankRows: parse.blankRows,
      orders: parse.sourceIds.length,
    },
    counts: {
      imported: result.imported,
      linked: result.linked,
      updated: result.updated,
      skipped: result.skipped,
      rejected: result.rejected,
      errored: result.errored,
      statusKept: result.statusKept,
    },
    rowsWithoutId: parse.rowsWithoutId,
    rejections: parse.rejections,
    errors: result.outcomes
      .filter((outcome) => outcome.action === "error")
      .map((outcome) => ({ id: outcome.id, code: outcome.errorCode ?? "unknown" })),
    missingInSource: result.missingInSource,
    exceptionCounts: result.exceptionCounts,
    sumaMismatches: findSumaMismatches(parse.orders),
    duplicateIds: await readDuplicateIds(pool, parse.crm.source),
    months,
  };
}

export async function buildCrmImportReport(
  pool: Pool,
  input: CrmImportReportInput,
): Promise<CrmImportReport> {
  const crms: CrmReportSection[] = [];
  for (const run of input.runs) {
    crms.push(await buildSection(pool, run.parse, run.result));
  }
  const sum = (pick: (section: CrmReportSection) => number): number =>
    crms.reduce((total, section) => total + pick(section), 0);
  return {
    generatedAt: input.generatedAt.toISOString(),
    dryRun: input.dryRun,
    sourceKind: input.sourceKind,
    totals: {
      imported: sum((section) => section.counts.imported),
      linked: sum((section) => section.counts.linked),
      updated: sum((section) => section.counts.updated),
      skipped: sum((section) => section.counts.skipped),
      rejected: sum((section) => section.counts.rejected),
      errored: sum((section) => section.counts.errored),
      rowsWithoutId: sum((section) => section.rowsWithoutId.length),
      missingInSource: sum((section) => section.missingInSource.length),
      duplicateIds: sum((section) => section.duplicateIds.length),
    },
    crms,
  };
}

const money = (value: number): string => value.toFixed(2);
const signed = (value: number): string => (value > 0 ? `+${money(value)}` : money(value));
const signedCount = (value: number): string => (value > 0 ? `+${value}` : String(value));

function listOrNone(items: readonly string[]): string {
  return items.length === 0 ? "niciunul" : items.join(", ");
}

function rowsLabel(rows: readonly number[]): string {
  return `${rows.length === 1 ? "rândul" : "rândurile"} ${rows.join(", ")}`;
}

export function renderCrmImportReportMarkdown(report: CrmImportReport): string {
  const lines: string[] = [];
  lines.push("# Raport de control — import CRM în Data Core (B05, pasul 2)", "");
  lines.push(`- Generat: ${report.generatedAt}`);
  lines.push(
    report.dryRun
      ? "- Mod: **DRY-RUN** — nu s-a scris nimic; numerele arată ce s-ar întâmpla."
      : "- Mod: **REAL** — comenzile au fost scrise în Data Core.",
  );
  lines.push(`- Sursa: ${report.sourceKind}`, "");

  const t = report.totals;
  lines.push("## Rezumat", "");
  lines.push(
    `Importate: ${t.imported} · legate de comenzi existente: ${t.linked} · actualizate: ${t.updated} · sărite: ${t.skipped} · respinse: ${t.rejected} · erori: ${t.errored} · rânduri fără ID: ${t.rowsWithoutId} · lipsă din foaie: ${t.missingInSource} · dubluri ID în DB (trebuie 0): ${t.duplicateIds}`,
    "",
  );
  // B05 pas 5: `totals` rămâne cu aceleași chei; numărul vine din secțiunile CRM.
  const statusKept = report.crms.reduce((total, section) => total + section.counts.statusKept, 0);
  lines.push(`Status păstrat din CRM (schimbare în așteptare să fie scrisă în foaie): ${statusKept}`, "");
  lines.push(
    "| CRM | Comenzi (ID-uri) în foaie | Importate | Legate de comenzi existente | Actualizate | Sărite | Respinse | Erori | Rânduri fără ID | Lipsă din foaie |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const section of report.crms) {
    lines.push(
      `| ${section.page} (${section.source}) | ${section.sheet.orders} | ${section.counts.imported} | ${section.counts.linked} | ${section.counts.updated} | ${section.counts.skipped} | ${section.counts.rejected} | ${section.counts.errored} | ${section.rowsWithoutId.length} | ${section.missingInSource.length} |`,
    );
  }
  lines.push("");

  for (const section of report.crms) {
    lines.push(`## ${section.page} (${section.source})`, "");
    lines.push(
      `Rânduri cu conținut citite: ${section.sheet.dataRows} (rânduri goale ignorate: ${section.sheet.blankRows}). Tabelul „Foaie” numără comenzile acceptate la import; cele respinse sunt mai jos.`,
      "",
    );
    lines.push("### Totaluri lunare (foaie față de Data Core)", "");
    lines.push(
      "| Luna | Foaie: comenzi | Foaie: rânduri | Foaie: Σ buc×preț | Foaie: Σ suma | DB: comenzi | DB: linii | DB: Σ buc×preț | DB: Σ total_amount | Dif.: comenzi | Dif.: rânduri | Dif.: Σ buc×preț | Dif.: Σ suma − total_amount |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const row of section.months) {
      lines.push(
        `| ${row.month} | ${row.sheet.orders} | ${row.sheet.rows} | ${money(row.sheet.sumQtyPrice)} | ${money(row.sheet.sumSuma)} | ${row.db.orders} | ${row.db.lines} | ${money(row.db.sumQtyPrice)} | ${money(row.db.totalAmount)} | ${signedCount(row.diff.orders)} | ${signedCount(row.diff.rows)} | ${signed(row.diff.sumQtyPrice)} | ${signed(row.diff.suma)} |`,
      );
    }
    if (section.months.length === 0) lines.push("| (nicio comandă) | 0 | 0 | 0.00 | 0.00 | 0 | 0 | 0.00 | 0.00 | 0 | 0 | 0.00 | 0.00 |");
    lines.push("");

    lines.push(`Dubluri ID în Data Core (trebuie 0): ${section.duplicateIds.length}${section.duplicateIds.length > 0 ? ` — ${section.duplicateIds.join(", ")}` : ""}`, "");

    lines.push("### Excepții la comenzile importate sau actualizate în această rulare", "");
    const codes = Object.keys(section.exceptionCounts).sort();
    if (codes.length === 0) lines.push("Nicio excepție.", "");
    else {
      for (const code of codes) lines.push(`- \`${code}\`: ${section.exceptionCounts[code]}`);
      lines.push("");
    }

    lines.push("### Comenzi respinse (nu s-au importat)", "");
    if (section.rejections.length === 0) lines.push("Nicio comandă respinsă.", "");
    else {
      for (const rejection of section.rejections) {
        lines.push(
          `- ${rejection.id}: ${rejection.codes.map((code) => `\`${code}\``).join(", ")} (${rowsLabel(rejection.rowNumbers)})`,
        );
      }
      lines.push("");
    }

    lines.push("### ID-uri unde suma ≠ Nr. buc × Pret", "");
    if (section.sumaMismatches.length === 0) lines.push("Niciun ID.", "");
    else {
      for (const item of section.sumaMismatches) {
        lines.push(
          `- ${item.id} (${item.month}, ${rowsLabel(item.rowNumbers)}): buc×preț ${money(item.sumQtyPrice)}, suma ${money(item.suma)}`,
        );
      }
      lines.push("");
    }

    lines.push("### Rânduri fără ID (nu se importă)", "");
    lines.push(
      section.rowsWithoutId.length === 0
        ? "Niciun rând."
        : `Rândurile din foaie: ${section.rowsWithoutId.join(", ")}.`,
      "",
    );

    lines.push("### ID-uri lipsă din foaie (rămân în Data Core, cu excepție)", "");
    lines.push(listOrNone(section.missingInSource), "");

    lines.push("### Erori la scriere", "");
    if (section.errors.length === 0) lines.push("Nicio eroare.", "");
    else {
      for (const error of section.errors) lines.push(`- ${error.id}: \`${error.code}\``);
      lines.push("");
    }
  }
  return `${lines.join("\n")}\n`;
}
