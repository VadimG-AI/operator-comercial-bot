import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { appendFile, open, readFile, stat, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const magic = Buffer.from("SLBKP001", "ascii");
const saltLength = 16;
const ivLength = 12;
const tagLength = 16;
const headerLength = magic.length + saltLength + ivLength;

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

export async function encryptBackupFile(
  inputPath: string,
  outputPath: string,
  passphrase: string,
): Promise<void> {
  if (passphrase.length < 16) throw new Error("Backup passphrase must have at least 16 characters");
  const salt = randomBytes(saltLength);
  const iv = randomBytes(ivLength);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  await writeFile(outputPath, Buffer.concat([magic, salt, iv]), { mode: 0o600 });
  await pipeline(createReadStream(inputPath), cipher, createWriteStream(outputPath, { flags: "a" }));
  await appendFile(outputPath, cipher.getAuthTag());
}

export async function decryptBackupFile(
  inputPath: string,
  outputPath: string,
  passphrase: string,
  expectedChecksum?: string,
): Promise<void> {
  if (expectedChecksum !== undefined) {
    const actual = await sha256File(inputPath);
    if (actual !== expectedChecksum) throw new Error("Backup checksum mismatch");
  }
  const size = (await stat(inputPath)).size;
  if (size <= headerLength + tagLength) throw new Error("Backup archive is truncated");
  const handle = await open(inputPath, "r");
  try {
    const header = Buffer.alloc(headerLength);
    const tag = Buffer.alloc(tagLength);
    await handle.read(header, 0, header.length, 0);
    await handle.read(tag, 0, tag.length, size - tagLength);
    if (!header.subarray(0, magic.length).equals(magic)) throw new Error("Invalid backup archive header");
    const salt = header.subarray(magic.length, magic.length + saltLength);
    const iv = header.subarray(magic.length + saltLength);
    const decipher = createDecipheriv("aes-256-gcm", scryptSync(passphrase, salt, 32), iv);
    decipher.setAuthTag(tag);
    await pipeline(
      createReadStream(inputPath, { start: headerLength, end: size - tagLength - 1 }),
      decipher,
      createWriteStream(outputPath, { mode: 0o600 }),
    );
  } finally {
    await handle.close();
  }
}

export function validateRestoreTarget(sourceDatabaseId: string, targetDatabaseId: string): void {
  if (sourceDatabaseId === targetDatabaseId) throw new Error("Restore target cannot be the source database");
  if (/prod(uction)?/i.test(targetDatabaseId)) throw new Error("Restore target cannot be a production database");
  if (!/restore|drill|test/i.test(targetDatabaseId)) {
    throw new Error("Restore target must be explicitly identified as restore, drill or test");
  }
}

async function main(): Promise<void> {
  const [mode, input, output, extra] = process.argv.slice(2);
  if (mode === "validate-target" && input !== undefined && output !== undefined) {
    validateRestoreTarget(input, output);
    return;
  }
  if ((mode !== "encrypt" && mode !== "decrypt" && mode !== "sha256") || input === undefined) {
    throw new Error("Usage: backup-archive <encrypt|decrypt|sha256|validate-target> ...");
  }
  if (mode === "sha256") {
    process.stdout.write(`${await sha256File(input)}\n`);
    return;
  }
  if (output === undefined) throw new Error("Output path is required");
  const passphraseFile = process.env.BACKUP_PASSPHRASE_FILE;
  if (passphraseFile === undefined) throw new Error("BACKUP_PASSPHRASE_FILE is required");
  const passphrase = (await readFile(passphraseFile, "utf8")).trim();
  if (mode === "encrypt") await encryptBackupFile(input, output, passphrase);
  else await decryptBackupFile(input, output, passphrase, extra);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
