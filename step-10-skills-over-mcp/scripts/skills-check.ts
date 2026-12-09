/**
 * Calls the Skills over MCP methods on a server as one signed-in user, for
 * clients (and Inspector versions) that don't show skills yet:
 * skills/list, then skills/get and resources/read for every file of every
 * skill. It checks each file's SHA-256 and size against the manifest, as a
 * host does before loading a skill, and prints cacheScope and ttlMs.
 *
 *   $env:MCP_TOKEN = "<access token from the MCP Inspector's Auth panel>"
 *   npm run skills:check -- --url https://learn-mcp-step-10.<subdomain>.workers.dev/mcp
 *   Remove-Item Env:MCP_TOKEN
 *
 * The token comes from an environment variable, never an argument, so it
 * stays out of your shell history. It prints only skill text and metadata,
 * never the token. Run it once with a token for each company and compare.
 */
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const PROTOCOL_VERSION = "2026-07-28";
const { values } = parseArgs({ options: { url: { type: "string" }, quiet: { type: "boolean", default: false } } });
const token = process.env.MCP_TOKEN;
if (!values.url || !token) {
  console.error("Set $env:MCP_TOKEN to an access token, and pass --url https://.../mcp");
  process.exit(1);
}

type Entry = { uri: string; frontmatter: { name: string; description: string }; resources: { uri: string; digest: string; size: number }[] };
type Reply = { result?: Record<string, unknown>; error?: { code: number; message: string } };

let nextId = 1;
async function rpc(method: string, params: Record<string, unknown> = {}, name?: string): Promise<Reply> {
  const response = await fetch(values.url!, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name ? { "Mcp-Name": name } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/skills": {} } },
          "io.modelcontextprotocol/clientInfo": { name: "skills-check", version: "1.0.0" },
        },
      },
    }),
  });
  if (response.status === 401) throw new Error("401: the token is missing, expired or for another server. Get a fresh one.");
  const text = await response.text();
  // The reply is either plain JSON or one server-sent event whose data line is the JSON.
  const json = text.trimStart().startsWith("{") ? text : (text.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "{}");
  return JSON.parse(json) as Reply;
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
const cache = (r: Reply) => `cacheScope=${String(r.result?.cacheScope)} ttlMs=${String(r.result?.ttlMs)}`;

const listed = await rpc("skills/list");
if (listed.error) throw new Error(`skills/list: ${listed.error.message}`);
const skills = (listed.result?.skills ?? []) as Entry[];
console.log(`skills/list: ${skills.length} skill(s), ${cache(listed)}`);

let failures = 0;
for (const skill of skills) {
  console.log(`\n== ${skill.frontmatter.name}  (${skill.uri})`);
  console.log(`   ${skill.frontmatter.description}`);
  const got = await rpc("skills/get", { uri: skill.uri });
  console.log(`   skills/get: ${got.error ? `ERROR ${got.error.message}` : cache(got)}`);
  for (const file of skill.resources) {
    const read = await rpc("resources/read", { uri: file.uri }, file.uri);
    const contents = (read.result?.contents as { text?: string }[] | undefined)?.[0];
    const text = contents?.text ?? "";
    const ok = !read.error && sha256(text) === file.digest && Buffer.byteLength(text, "utf8") === file.size;
    if (!ok) failures++;
    console.log(`   ${ok ? "OK  " : "FAIL"} ${file.uri}  ${file.digest.slice(0, 19)}...  ${file.size} bytes  ${cache(read)}`);
    if (!values.quiet && file.uri === skill.uri) console.log(text.replace(/^/gm, "   | "));
  }
}
console.log(failures ? `\n${failures} file(s) did not match their digest or size.` : "\nEvery file matched its digest and size.");
process.exit(failures ? 1 : 0);
