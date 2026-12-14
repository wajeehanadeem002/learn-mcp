/**
 * Reads the shared skills from their folders in src/skills/<name>/, for
 * scripts/build-skills.ts (which embeds them in the Worker) and for
 * test/node/skill-versions.test.ts (which checks each skill's version).
 *
 * A skill folder is any folder in src/skills/ with a SKILL.md in it. The
 * TypeScript next to them (index.ts, playbook.ts) is the server code that
 * serves them, not a skill.
 */
import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "skills");

/** Every file under `dir`, as /-separated paths relative to it, sorted. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    // Ask about the file itself. OneDrive tags the files it syncs, and readdir
    // then reports an ordinary file as a link. lstat doesn't, and a real link
    // is still refused: it could point outside the skill's folder.
    if (!(await lstat(path)).isFile()) throw new Error(`${path}: only plain files and folders can go in a skill`);
    found.push(relative(dir, path).split(sep).join("/"));
  }
  return found.sort();
}

/** Each shared skill's files, name -> (path -> text), with LF line endings. */
export async function readSharedSkills(): Promise<Record<string, Record<string, string>>> {
  const skills: Record<string, Record<string, string>> = {};
  for (const entry of (await readdir(SKILLS_DIR, { withFileTypes: true })).sort((x, y) => x.name.localeCompare(y.name))) {
    if (!entry.isDirectory()) continue;
    const dir = join(SKILLS_DIR, entry.name);
    const paths = await filesUnder(dir);
    if (!paths.includes("SKILL.md")) throw new Error(`src/skills/${entry.name}/ has no SKILL.md`);
    const files: Record<string, string> = {};
    for (const path of paths) {
      // LF always: Git on Windows may check files out with CRLF, and one
      // different byte would give a different digest (and a new approval) for
      // the same skill depending on whose machine deployed it.
      files[path] = (await readFile(join(dir, path), "utf8")).replaceAll("\r\n", "\n");
    }
    skills[entry.name] = files;
  }
  return skills;
}

/**
 * One digest for a whole skill: SHA-256 over each file's path and SHA-256, in
 * path order. It changes when any file is added, removed, renamed or edited,
 * which is exactly when a client's approval of the skill lapses.
 */
export function skillDigest(files: Record<string, string>): string {
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const manifest = Object.keys(files)
    .sort()
    .map((path) => `${path} ${sha(files[path]!)}\n`)
    .join("");
  return `sha256:${sha(manifest)}`;
}

/** The `metadata.version` line of a SKILL.md's frontmatter, or undefined. */
export function skillVersion(skillMd: string): string | undefined {
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(skillMd)?.[1] ?? "";
  return /^\s+version:\s*"?([^"\n]+)"?\s*$/m.exec(frontmatter)?.[1];
}
