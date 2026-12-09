import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { getCompanyPlaybook } from "../company/playbook";
import { getTenant } from "../tenant";
import { SHARED_SKILL_FILES } from "./files.generated";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./playbook";

/**
 * Skills over MCP (io.modelcontextprotocol/skills): the server's skills, served
 * next to its tools.
 *
 * What the SDK's SkillsExtension does for us, once attached to a server:
 *   - answers skills/list and skills/get, and serves every skill file through
 *     resources/read on a skill://{+path} template;
 *   - declares the extension in the server's capabilities;
 *   - checks every entry we return (name rules, SKILL.md listed, files inside
 *     the skill's folder) and adds ttlMs and cacheScope to each reply.
 *
 * What we still decide, in the SkillSource below:
 *   - WHICH skills each caller sees: every company gets the shared skills
 *     (the folders next to this file, versioned in versions.json and embedded
 *     at build time by scripts/build-skills.ts), and the company-playbook skill built
 *     from ITS OWN playbook, chosen by getTenant() (the verified token), never
 *     by anything in the request. Every company's playbook has the same URI,
 *     so there is no company ID in a URI to guess or swap;
 *   - the cache scope: "private", because the list and the playbook depend on
 *     who is asking, so no shared cache may hand one company's answer to another;
 *   - the digests: skillEntry() hashes the exact bytes we serve, so any change
 *     to a skill, including an admin's edit to the playbook, is a new digest,
 *     and clients ask the user to approve the skill again.
 */

const BASE_URI = "skill://";
/** Every skill lives under skill://stockroom/<name>/. */
const PREFIX = "stockroom";
const ROOT = `${BASE_URI}${PREFIX}/`;

/** One skill's files, path under its folder -> text. */
type SkillFiles = Record<string, string>;

/** The skill named `name` for the caller, or undefined if they have no such skill. */
async function filesOf(name: string): Promise<SkillFiles | undefined> {
  if (name === PLAYBOOK_SKILL_NAME) {
    const playbook = await getCompanyPlaybook(getTenant());
    return playbook === null ? undefined : { "SKILL.md": renderPlaybookSkill(playbook) };
  }
  return Object.hasOwn(SHARED_SKILL_FILES, name) ? SHARED_SKILL_FILES[name] : undefined;
}

/** The skill name and file path in a skill:// URI of ours, or undefined for any other URI. */
function parse(uri: string): { name: string; path: string } | undefined {
  if (!uri.startsWith(ROOT)) return undefined;
  const rest = uri.slice(ROOT.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  return { name: rest.slice(0, slash), path: rest.slice(slash + 1) };
}

async function entryFor(name: string, files: SkillFiles): Promise<Skill> {
  return skillEntry(`${PREFIX}/${name}`, files, { baseUri: BASE_URI });
}

/** Every skill the caller may see: the shared ones, plus their company's playbook if an admin has written one. */
async function skillsForCaller(): Promise<Skill[]> {
  const skills = await Promise.all(Object.entries(SHARED_SKILL_FILES).map(([name, files]) => entryFor(name, files)));
  try {
    const playbook = await filesOf(PLAYBOOK_SKILL_NAME);
    if (playbook) skills.push(await entryFor(PLAYBOOK_SKILL_NAME, playbook));
  } catch (error) {
    // The database being down shouldn't hide the shared skills too. The
    // playbook is simply missing from this list; skills/get still reports it.
    const { requestId } = getTenant();
    console.error("company playbook unavailable for skills/list", { requestId, error: String(error) });
  }
  return skills;
}

const source: SkillSource = {
  // Two or three skills: one page, no cursor.
  async list() {
    return { skills: await skillsForCaller() };
  },

  async get(uri) {
    const target = parse(uri);
    if (!target || target.path !== "SKILL.md") return undefined;
    const files = await filesOf(target.name);
    return files ? entryFor(target.name, files) : undefined;
  },

  async read(uri) {
    const target = parse(uri);
    if (!target) return undefined;
    const files = await filesOf(target.name);
    // Only files the skill's entry lists: a path not in the map is "not found".
    if (!files || !Object.hasOwn(files, target.path)) return undefined;
    return { text: files[target.path]!, mimeType: target.path.endsWith(".md") ? "text/markdown" : "text/plain" };
  },

  // Each SKILL.md also appears in resources/list, so a client without the
  // extension still sees the skills as ordinary resources it can read.
  async listResources() {
    return (await skillsForCaller()).map((skill) => ({
      uri: skill.uri,
      name: skill.frontmatter.name,
      description: skill.frontmatter.description,
      mimeType: "text/markdown",
    }));
  },
};

/**
 * One extension for every request's server: it holds configuration only (the
 * source and the cache hint), never anyone's data, so sharing it across
 * requests is safe. strict: an entry that breaks the spec's rules fails loudly
 * instead of quietly vanishing from the list.
 */
const skills = new SkillsExtension({
  source,
  baseUri: BASE_URI,
  cacheHint: { ttlMs: 60_000, cacheScope: "private" },
  strict: true,
});

/** URIs of the shared skills' SKILL.md files, for tests and docs. */
export const SHARED_SKILL_URIS = Object.keys(SHARED_SKILL_FILES).map((name) => `${ROOT}${name}/SKILL.md`);
export const PLAYBOOK_SKILL_URI = `${ROOT}${PLAYBOOK_SKILL_NAME}/SKILL.md`;

export function registerSkills(server: McpServer): void {
  skills.attach(server);
}
