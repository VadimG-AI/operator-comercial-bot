import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import {
  decryptBackupFile,
  encryptBackupFile,
  sha256File,
  validateRestoreTarget,
} from "../../scripts/backup-archive.js";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("encrypted backup archive", () => {
  test("round-trips a fixture and rejects wrong key or checksum", async () => {
    const directory = await mkdtemp(join(tmpdir(), "skin-look-backup-"));
    temporaryDirectories.push(directory);
    const source = join(directory, "source.dump");
    const encrypted = join(directory, "backup.enc");
    const restored = join(directory, "restored.dump");
    await writeFile(source, "contacts=2\norders=3\nchecksum-fixture", "utf8");

    await encryptBackupFile(source, encrypted, "correct horse battery staple");
    const checksum = await sha256File(encrypted);
    expect(checksum).toMatch(/^[a-f0-9]{64}$/);
    await expect(decryptBackupFile(encrypted, restored, "wrong key")).rejects.toThrow();
    await decryptBackupFile(encrypted, restored, "correct horse battery staple", checksum);
    expect(await readFile(restored, "utf8")).toBe("contacts=2\norders=3\nchecksum-fixture");
    await expect(
      decryptBackupFile(encrypted, restored, "correct horse battery staple", "0".repeat(64)),
    ).rejects.toThrow(/checksum/i);
  });

  test("refuses source and production restore targets", () => {
    expect(() => validateRestoreTarget("skinlook_staging", "skinlook_staging")).toThrow(/source/i);
    expect(() => validateRestoreTarget("skinlook_staging", "skinlook_production")).toThrow(/production/i);
    expect(() => validateRestoreTarget("skinlook_staging", "skinlook_restore_drill")).not.toThrow();
  });

  test("shell entrypoints require file-based secrets and a separate restore target", async () => {
    const [backup, restore, drill] = await Promise.all([
      readFile(join(process.cwd(), "scripts", "backup-postgres.sh"), "utf8"),
      readFile(join(process.cwd(), "scripts", "restore-postgres.sh"), "utf8"),
      readFile(join(process.cwd(), "scripts", "recovery-drill.sh"), "utf8"),
    ]);
    expect(backup).toContain("BACKUP_PASSPHRASE_FILE");
    expect(backup).not.toMatch(/--password|PGPASSWORD=/);
    expect(restore).toContain("validate-target");
    expect(restore).toContain("--exit-on-error");
    expect(drill).toContain("_restore_drill");
    expect(drill).toContain("table_checksums");
  });
});
