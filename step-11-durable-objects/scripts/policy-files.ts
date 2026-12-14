/**
 * Reads a folder of policy files (policies/<label>/*.md) and splits each into
 * rules. Shared by npm run embed and npm run eval:retrieval, so both load the
 * same documents the same way.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { splitRules, type PolicyRule } from "../src/sales/policy-text.ts";

export const POLICIES_DIR = join(import.meta.dirname, "..", "policies");
export const LABEL = /^[a-z0-9-]{1,40}$/;

export type PolicyFile = { documentId: string; title: string; rules: PolicyRule[] };

/** Every .md file in policies/<label>, split into rules. The file name is the document ID. */
export async function readPolicies(label: string): Promise<PolicyFile[]> {
  if (!LABEL.test(label)) throw new Error(`"${label}" isn't a policies folder name (lowercase letters, digits and -).`);
  const dir = join(POLICIES_DIR, label);
  const files = (await readdir(dir).catch(() => {
    throw new Error(`No policies folder ${dir}. Pass --policies with the name of a folder in policies/.`);
  })).filter((f) => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`${dir} has no .md files.`);
  const documents: PolicyFile[] = [];
  for (const file of files) {
    const documentId = file.slice(0, -".md".length);
    if (!LABEL.test(documentId)) throw new Error(`${file}: name policy files in lowercase letters, digits and -, e.g. credit-terms.md.`);
    try {
      const { title, rules } = splitRules(await readFile(join(dir, file), "utf8"));
      documents.push({ documentId, title, rules });
    } catch (error) {
      throw new Error(`${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  return documents;
}
