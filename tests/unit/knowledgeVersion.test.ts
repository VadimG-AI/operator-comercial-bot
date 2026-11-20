import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { computeKnowledgeVersion } from "../../src/ai/knowledgeVersion.js";

const sourceFiles = [
  "seller-playbook.md",
  "products.json",
  "offers.json",
  "policies.json",
  "ad-routes.json",
] as const;

const roots: string[] = [];

function temporaryKnowledgeDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), "skin-look-knowledge-version-"));
  mkdirSync(join(root, "fixtures", "catalog"), { recursive: true });
  roots.push(root);
  return root;
}

function writeKnowledgeFiles(
  root: string,
  contents: Partial<Record<(typeof sourceFiles)[number], Buffer | string>> = {},
  order: readonly (typeof sourceFiles)[number][] = sourceFiles,
): void {
  const directory = join(root, "fixtures", "catalog");
  for (const fileName of order) {
    writeFileSync(
      join(directory, fileName),
      contents[fileName] ?? Buffer.from(`fixture:${fileName}\n`, "utf8"),
    );
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("computeKnowledgeVersion", () => {
  test("same bytes produce the same lowercase SHA-256 digest", () => {
    const first = temporaryKnowledgeDirectory();
    const second = temporaryKnowledgeDirectory();
    writeKnowledgeFiles(first);
    writeKnowledgeFiles(second);

    const version = computeKnowledgeVersion(first);
    expect(computeKnowledgeVersion(second)).toBe(version);
    expect(version).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each(sourceFiles)("changing one byte in %s changes the digest", (changedFile) => {
    const root = temporaryKnowledgeDirectory();
    const original = Object.fromEntries(
      sourceFiles.map((fileName) => [fileName, Buffer.from(`fixture:${fileName}\n`, "utf8")]),
    ) as Record<(typeof sourceFiles)[number], Buffer>;
    writeKnowledgeFiles(root, original);
    const originalVersion = computeKnowledgeVersion(root);

    const changedBytes = Buffer.from(original[changedFile]);
    changedBytes[0] = changedBytes[0]! ^ 1;
    writeKnowledgeFiles(root, { ...original, [changedFile]: changedBytes });

    expect(computeKnowledgeVersion(root)).not.toBe(originalVersion);
  });

  test("parsed-equivalent JSON with different bytes produces a different digest", () => {
    const compact = temporaryKnowledgeDirectory();
    const spaced = temporaryKnowledgeDirectory();
    writeKnowledgeFiles(compact, { "products.json": '{"products":[]}' });
    writeKnowledgeFiles(spaced, { "products.json": '{ "products": [] }' });

    expect(JSON.parse('{"products":[]}')).toEqual(JSON.parse('{ "products": [] }'));
    expect(computeKnowledgeVersion(compact)).not.toBe(computeKnowledgeVersion(spaced));
  });

  test("file timestamps and directory-entry order do not affect the digest", () => {
    const first = temporaryKnowledgeDirectory();
    const second = temporaryKnowledgeDirectory();
    writeKnowledgeFiles(first);
    writeKnowledgeFiles(second, {}, [...sourceFiles].reverse());

    const oldTime = new Date("2001-01-01T00:00:00.000Z");
    const newTime = new Date("2035-12-31T23:59:59.000Z");
    for (const fileName of sourceFiles) {
      utimesSync(join(first, "fixtures", "catalog", fileName), oldTime, oldTime);
      utimesSync(join(second, "fixtures", "catalog", fileName), newTime, newTime);
    }

    expect(computeKnowledgeVersion(second)).toBe(computeKnowledgeVersion(first));
  });

  test("a missing runtime-knowledge file throws a clear error", () => {
    const root = temporaryKnowledgeDirectory();
    writeKnowledgeFiles(root);
    rmSync(join(root, "fixtures", "catalog", "seller-playbook.md"));

    expect(() => computeKnowledgeVersion(root)).toThrow(/seller-playbook\.md/);
  });
});
