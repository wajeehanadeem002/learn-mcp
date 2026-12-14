/**
 * test-lexicon-v1: a stand-in for the embeddings model, for tests and CI.
 *
 * It is NOT a model and understands nothing. It turns words into numbers with
 * a short fixed word list, so that "refund" and "return", or "PO" and
 * "purchase order", land in the same place (book field guide F4). That is just
 * enough for tests to check the plumbing (dimensions, the company filter,
 * citations, the threshold, abstaining) with no network, no account and the
 * same answer every run. The quality of search by meaning is measured with the
 * real model (npm run eval:retrieval), never with this.
 *
 * How it works:
 *   1. lowercase the text, read "%" as "percent", split it into words;
 *   2. drop small words that carry no meaning ("the", "can", "I");
 *   3. trim a plural "s" and map synonyms to one word ("refunds" -> "return");
 *   4. add 1 to one of the 1,024 slots for each word, the slot chosen by a hash;
 *   5. scale the result to length 1, as cosine distance expects.
 * Texts sharing more words point in closer directions. Unrelated texts share
 * no slots (or only by hash collision), so their similarity is near 0.
 */
import { DIMENSIONS } from "./vectors.ts";

const STOP_WORDS = new Set(
  ("a an the and or of to for in on at by with is are be been can could i we you our my your me us it its this that " +
    "these those what which who how when do does did if any may might will would should from as up than so there " +
    "their they them have has had get got about into out per").split(" "),
);

/** Synonyms, after the plural is trimmed. Each maps to the word the policies use. */
const SYNONYMS: Record<string, string[]> = {
  refund: ["return"],
  exchange: ["return"],
  returned: ["return"],
  reduction: ["discount"],
  markdown: ["discount"],
  off: ["discount"],
  opened: ["open"],
  unsealed: ["open"],
  used: ["open"],
  unopened: ["sealed"],
  damaged: ["damage"],
  broken: ["damage"],
  faulty: ["damage"],
  fault: ["damage"],
  defective: ["damage"],
  paid: ["pay"],
  payment: ["pay"],
  paying: ["pay"],
  overdue: ["late"],
  po: ["purchase", "order"],
  client: ["customer"],
  buyer: ["customer"],
  product: ["item"],
  fridge: ["cold"],
  refrigerated: ["cold"],
  chilled: ["cold"],
  freezer: ["cold"],
  vaccine: ["cold"],
};

/** The words a text is reduced to, in order. Exported so tests can show what the stand-in "sees". */
export function testTokens(text: string): string[] {
  const words = text.toLowerCase().replaceAll("%", " percent ").split(/[^a-z0-9]+/);
  const tokens: string[] = [];
  for (const word of words) {
    if (word === "" || STOP_WORDS.has(word)) continue;
    const singular = word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
    tokens.push(...(SYNONYMS[singular] ?? [singular]));
  }
  return tokens;
}

/** One text's 1,024 numbers, scaled to length 1. The same text always gives the same numbers. */
export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = testTokens(text);
  // A text with no meaningful words still needs a direction (a zero vector has
  // no angle, and pgvector's cosine distance would be NaN): give it its own slot.
  for (const token of tokens.length > 0 ? tokens : ["(no words)"]) vector[slotFor(token)]! += 1;
  const length = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  return vector.map((x) => x / length);
}

/** FNV-1a, a small well-known hash: the same word always picks the same slot. */
function slotFor(token: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < token.length; i++) {
    hash ^= token.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % DIMENSIONS;
}
