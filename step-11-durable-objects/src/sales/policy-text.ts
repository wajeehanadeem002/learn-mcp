/**
 * Splits a policy document into ONE PASSAGE PER RULE, each with the line it is
 * on, so a search can cite "Discounts, line 6" and a person can check it.
 *
 * Why one rule and not the whole document (book lesson 19.16): a search
 * returns rows. If a row is a whole document, the best match is the whole
 * discount policy and the citation points at its first line, not the rule that
 * answers. One rule per row puts the answer and its citation in the same place.
 *
 * The format (see policies/alpha/discounts.md):
 *
 *   # Discounts                      line 1: the title
 *   Owner: Sales manager             any other lines before the rules are kept
 *                                    out of the passages (blank lines too)
 *   1. A new customer may get ...    a rule: a number, a dot, the text
 *   2. A returning customer ...
 *      ... a rule may continue on    indented lines join the rule above
 *      the next lines, indented.
 *
 * Line numbers count EVERY line of the file, the title, the owner and blank
 * lines included, so "line 6" is line 6 in any editor.
 *
 * Pure text in, rules out: no database, no network. Shared by
 * add_policy_document, npm run embed and the tests.
 */

export const MAX_DOCUMENT_LENGTH = 20_000;
export const MAX_RULES = 100;
export const MAX_RULE_LENGTH = 1000;
export const MAX_TITLE_LENGTH = 120;

export type PolicyRule = { line: number; content: string };
export type PolicyDocument = { title: string; rules: PolicyRule[] };

/** A document that can't be split, with a message saying how to fix it. */
export class PolicyTextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyTextError";
  }
}

const TITLE = /^#\s+(.+)$/;
const RULE = /^(\d{1,3})\.\s+(.+)$/;
const CONTINUATION = /^\s{2,}\S/;

export function splitRules(text: string): PolicyDocument {
  if (text.length > MAX_DOCUMENT_LENGTH) {
    throw new PolicyTextError(`The document is ${text.length} characters; the limit is ${MAX_DOCUMENT_LENGTH}. Split it into smaller documents.`);
  }
  const lines = text.replace(/\r\n?/g, "\n").split("\n");

  const titleMatch = TITLE.exec(lines[0]?.trim() ?? "");
  if (!titleMatch) throw new PolicyTextError('The first line must be the title, written "# Title".');
  const title = titleMatch[1]!.trim();
  if (title.length > MAX_TITLE_LENGTH) throw new PolicyTextError(`The title is longer than ${MAX_TITLE_LENGTH} characters.`);

  const rules: PolicyRule[] = [];
  lines.forEach((raw, index) => {
    const line = index + 1;
    const rule = RULE.exec(raw.trim());
    if (rule && !CONTINUATION.test(raw)) {
      const number = Number(rule[1]);
      if (number !== rules.length + 1) {
        throw new PolicyTextError(`Line ${line} is rule ${number}, but rule ${rules.length + 1} was expected. Number the rules 1, 2, 3 in order.`);
      }
      rules.push({ line, content: rule[2]!.trim() });
    } else if (CONTINUATION.test(raw) && rules.length > 0) {
      // An indented line continues the rule above; the citation stays on the rule's first line.
      rules[rules.length - 1]!.content += ` ${raw.trim()}`;
    }
  });

  if (rules.length === 0) throw new PolicyTextError('The document has no rules. Write each rule on its own line as "1. ...", "2. ...".');
  if (rules.length > MAX_RULES) throw new PolicyTextError(`The document has ${rules.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  for (const rule of rules) {
    if (rule.content.length > MAX_RULE_LENGTH) {
      throw new PolicyTextError(`The rule on line ${rule.line} is ${rule.content.length} characters; the limit is ${MAX_RULE_LENGTH}. Split it into shorter rules.`);
    }
  }
  return { title, rules };
}
