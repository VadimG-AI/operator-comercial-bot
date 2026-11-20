import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import {
  RUNTIME_KNOWLEDGE_FILE_MANIFEST,
  runtimeKnowledgeFilePath,
} from "./runtimeKnowledge.js";

const HASH_FORMAT_HEADER = Buffer.from("skin-look-runtime-knowledge\0v1\0", "utf8");

export function computeKnowledgeVersion(baseDir: string): string {
  const hash = createHash("sha256");
  hash.update(HASH_FORMAT_HEADER);

  for (const entry of RUNTIME_KNOWLEDGE_FILE_MANIFEST) {
    let contents: Buffer;
    try {
      contents = readFileSync(runtimeKnowledgeFilePath(baseDir, entry.key));
    } catch {
      throw new Error(
        `Unable to read runtime knowledge file: ${entry.fileName} (${entry.logicalLabel})`,
      );
    }

    const label = Buffer.from(entry.logicalLabel, "utf8");
    const labelLength = Buffer.allocUnsafe(4);
    labelLength.writeUInt32BE(label.byteLength);
    const contentLength = Buffer.allocUnsafe(8);
    contentLength.writeBigUInt64BE(BigInt(contents.byteLength));

    hash.update(labelLength);
    hash.update(label);
    hash.update(contentLength);
    hash.update(contents);
  }

  return hash.digest("hex");
}
