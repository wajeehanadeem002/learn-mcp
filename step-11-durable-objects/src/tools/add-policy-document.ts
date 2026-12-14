import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/client";
import { embed } from "../embeddings";
import { MAX_DOCUMENT_LENGTH, MAX_RULE_LENGTH, MAX_RULES, PolicyTextError, splitRules, type PolicyDocument } from "../sales/policy-text";
import { ReplacedDocument, replaceDocument } from "../sales/policy-write";
import { getTenant } from "../tenant";
import { adminOnly, databaseFailure, searchUnavailable, toolError, unknownFieldError } from "./errors";
import { checkWriteLimit } from "./write-limit";

const ACTION = "save the policy document";

export function registerAddPolicyDocument(server: McpServer): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Admins only. Add a sales policy document to the user's company, or replace the stored version of one, so " +
        "search_sales_policy can find and cite its rules. document_id is a short lowercase id such as 'discounts' or " +
        "'credit-terms'; using an id the company already has REPLACES that whole document: its old rules are deleted. " +
        'text is the whole document: the first line is the title ("# Discounts"), then each rule on its own line, ' +
        'numbered in order ("1. ...", "2. ..."); indented lines continue the rule above, other lines are ignored. ' +
        `At most ${MAX_DOCUMENT_LENGTH} characters, ${MAX_RULES} rules and ${MAX_RULE_LENGTH} characters a rule. ` +
        "Use this only when an admin gives you the policy text and asks to add or update it; pass their text exactly, " +
        "never write or reword rules yourself. Before replacing an existing document, confirm with the user. " +
        "Sending the same text again changes nothing. If the user is not an admin, this returns a 403 error: tell " +
        "them to ask a company admin.",
      inputSchema: z.strictObject(
        {
          document_id: z
            .string({ error: "document_id must be a short id such as 'discounts'." })
            .trim()
            .regex(
              /^[a-z0-9-]{1,40}$/,
              "document_id must be 1 to 40 lowercase letters, digits or hyphens, such as 'discounts' or 'credit-terms'.",
            )
            .describe("The document's id, such as 'discounts'. An existing id replaces that document."),
          text: z
            .string({ error: "text must be the whole policy document, as text." })
            .min(1, "text is empty: pass the whole policy document.")
            .max(
              MAX_DOCUMENT_LENGTH,
              `text is too large: a document can be at most ${MAX_DOCUMENT_LENGTH} characters. ` +
                "Ask the user to split it into smaller documents, each with its own document_id. Nothing was saved.",
            )
            .describe(`The whole document: "# Title" on the first line, then numbered rules. At most ${MAX_DOCUMENT_LENGTH} characters.`),
        },
        { error: unknownFieldError("add_policy_document", "document_id and text") },
      ),
      outputSchema: ReplacedDocument,
      // It writes, so not read-only. Replacing an existing document deletes its
      // old rules, so destructive. The same text twice leaves the same rows and
      // the same version (replaceDocument skips an unchanged document), so
      // idempotent. It touches only this server's own database and Workers AI,
      // which returns the same vectors for the same text, so not open-world.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ document_id, text }) => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      // The role comes from the member table for THIS request, so a demoted
      // admin is refused on their very next call.
      if (tenant.role !== "admin") return adminOnly("add or replace policy documents");

      // 1. Split before spending anything: a bad document stops here.
      let doc: PolicyDocument;
      try {
        doc = splitRules(text);
      } catch (error) {
        if (error instanceof PolicyTextError) {
          return toolError(`${error.message} Nothing was saved. Show the user what to fix; don't rewrite their rules yourself.`);
        }
        throw error;
      }

      // 2. Embed every rule, outside the transaction, so a slow call to
      //    Workers AI never holds a database connection open.
      let embedded: Awaited<ReturnType<typeof embed>>;
      try {
        embedded = await embed(doc.rules.map((r) => r.content));
      } catch (error) {
        return searchUnavailable(ACTION, error);
      }

      // 3. Replace the stored version in ONE transaction, with the company set.
      //    The company comes from the verified token, never from the model.
      let saved: ReplacedDocument;
      try {
        saved = await forTenant(
          tenant,
          (client) =>
            replaceDocument(client, tenant.orgId, {
              ...doc,
              documentId: document_id,
              vectors: embedded.vectors,
              model: embedded.model,
              updatedBy: tenant.userId,
            }),
          { readOnly: false },
        );
      } catch (error) {
        return databaseFailure(ACTION, error);
      }

      const lines = `lines ${saved.lines.join(", ")}`;
      const summary =
        saved.status === "unchanged"
          ? `"${saved.title}" (${saved.document_id}) is already stored exactly like this, version ${saved.version}: nothing changed.`
          : saved.status === "created"
            ? `Added "${saved.title}" (${saved.document_id}), version 1, with ${saved.passages} rules on ${lines}. ` +
              "search_sales_policy can find them now."
            : `Replaced "${saved.title}" (${saved.document_id}) with version ${saved.version}: its ${saved.previous_passages} ` +
              `old rules were removed and ${saved.passages} rules stored, on ${lines}. search_sales_policy now finds only the new version.`;
      return { content: [{ type: "text", text: summary }], structuredContent: saved };
    },
  );
}
