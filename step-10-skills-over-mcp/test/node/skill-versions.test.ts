/**
 * Every shared skill is versioned (src/skills/versions.json): its SKILL.md's
 * metadata.version names the latest entry, and that entry's digest is the
 * skill's current content. Editing a skill without releasing a new version
 * fails here, so a changed skill (which clients must approve again) never
 * ships under an old version number.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readSharedSkills, SKILLS_DIR, skillDigest, skillVersion } from "../../scripts/skill-files.ts";

type Release = { version: string; digest: string; notes: string };
const versions = JSON.parse(await readFile(join(SKILLS_DIR, "versions.json"), "utf8")) as Record<string, Release[]>;
const skills = await readSharedSkills();

describe("shared skill versions", () => {
  it("records every shared skill, and only those", () => {
    expect(Object.keys(versions).sort()).toEqual(Object.keys(skills).sort());
  });

  it.each(Object.keys(skills))("%s: its version is the latest release, and that release's digest is its content", (name) => {
    const files = skills[name]!;
    const releases = versions[name]!;
    const latest = releases.at(-1)!;
    const version = skillVersion(files["SKILL.md"]!);
    const digest = skillDigest(files);
    expect(version, `${name}: SKILL.md needs metadata.version`).toMatch(/^\d+\.\d+\.\d+$/);
    expect(
      { version, digest },
      `${name} changed. Bump metadata.version in its SKILL.md, then add {"version", "digest": "${digest}", "notes"} ` +
        "to src/skills/versions.json.",
    ).toEqual({ version: latest.version, digest: latest.digest });
    expect(latest.notes.trim(), `${name} ${latest.version}: say what changed in notes`).not.toBe("");
  });

  it.each(Object.keys(skills))("%s: no version number or content was released twice", (name) => {
    const releases = versions[name]!;
    expect(new Set(releases.map((r) => r.version)).size).toBe(releases.length);
    expect(new Set(releases.map((r) => r.digest)).size).toBe(releases.length);
  });
});
