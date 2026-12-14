import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { errorSummary, forTenant } from "../db/client";
import { CreatedOrder, findInCompany, MAX_ORDER_LINES, NotFoundInCompany, submitDraftOrder } from "../sales/create-order";
import { DraftView, viewDraft } from "../sales/draft-view";
import { userState } from "../state";
import { DRAFT_TTL_HOURS, type Draft, type UpdateResult } from "../state/user-state";
import { getTenant, type TenantContext } from "../tenant";
import { databaseFailure, toolError, type ToolError, unknownFieldError } from "./errors";
import { dateField } from "./fields";
import { checkOrderDate, checkRepeatedProducts, idField, notFoundError, orderLine, orderText, today } from "./order-fields";
import { checkWriteLimit } from "./write-limit";

/**
 * A draft order, built over several messages and then submitted.
 *
 * The draft lives in the signed-in user's own UserState object; the order it
 * becomes lives in Neon. The tools do the slow work (Neon) and the object only
 * quick storage work, so one slow query never holds up the user's other calls.
 */

export function registerDraftTools(server: McpServer): void {
  registerAddToDraft(server);
  registerViewDraft(server);
  registerClearDraft(server);
  registerSubmitDraft(server);
}

const UNFINISHED =
  "An earlier submit of this draft never got a clear answer, so the draft is locked: its order may already exist. " +
  "Call submit_draft again, which can't create a second order. Nothing was changed.";

/** The user's object couldn't be reached. Log it for us; tell the model what is safe to do next. */
function draftUnavailable(action: string, next: string, error: unknown): ToolError {
  console.error(`the user's draft failed while trying to ${action}`, errorSummary(error));
  return toolError(`Could not ${action} because drafts are temporarily unavailable. ${next} If it keeps failing, tell the user.`);
}

function registerAddToDraft(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      description:
        "Starts or changes the user's draft order: a customer, an order date, and products with quantities. Nothing is " +
        "ordered until submit_draft. Use this when the user is building an order up over several messages ('start an " +
        "order for Blue Harbor', 'add 3 desk lamps', 'make that 5', 'take the chair off'). If they give a complete, " +
        "confirmed order in one go, use create_order instead. " +
        "Pass only what changes; the rest of the draft stays. Each line SETS a product's total quantity, it doesn't add " +
        "to it: if the draft has 3 and the user wants 2 more, pass 5. Quantity 0 takes the product off. " +
        "customer_id and product_id are ids from open_order_form, find_products or get_sales_summary; never guess one. " +
        "Each user has one draft per company, the same one in every conversation and app, so if you didn't start it in " +
        "this conversation, call view_draft first. Returns the whole draft at today's prices, in the company's " +
        "currency, and what it still needs. " +
        `A draft left unchanged for ${DRAFT_TTL_HOURS} hours is cleared.`,
      inputSchema: z.strictObject(
        {
          customer_id: idField("customer_id").optional().describe("The customer's id. Omit to leave the customer as it is."),
          ordered_on: dateField("ordered_on", "The order date, YYYY-MM-DD, not in the future. Omit to leave it as it is; a draft with no date is dated the day it is submitted."),
          lines: z
            .array(orderLine({ minQuantity: 0 }), { error: "lines must be a list of { product_id, quantity }." })
            .min(1, "lines must have at least one product: leave lines out to change only the customer or date.")
            .max(MAX_ORDER_LINES, `An order can have at most ${MAX_ORDER_LINES} lines.`)
            .optional()
            .describe("Only the products to add, change or take off, each once."),
        },
        { error: unknownFieldError("add_to_draft", "customer_id, ordered_on and lines") },
      ),
      outputSchema: DraftView,
      // It can overwrite a quantity, customer or date already on the draft, so
      // it counts as destructive. It sets values rather than adding to them, so
      // a repeated call changes nothing more: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer_id, ordered_on, lines = [] }) => {
      // Company and user come from the verified token, never from the model.
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      if (customer_id === undefined && ordered_on === undefined && lines.length === 0) {
        return toolError("Pass at least one of customer_id, ordered_on and lines. To see the draft, use view_draft. The draft wasn't changed.");
      }
      const problem =
        checkRepeatedProducts(lines, "The draft wasn't changed.") ??
        (ordered_on ? checkOrderDate(ordered_on, "The draft wasn't changed.") : null);
      if (problem) return problem;

      // Refuse a wrong id now, while the user is still talking about it, not at
      // submit. Taking a product off needs no check: it may be gone from the catalog.
      try {
        await forTenant(
          tenant,
          (client) =>
            findInCompany(client, tenant.orgId, {
              customerId: customer_id,
              productIds: lines.filter((l) => l.quantity > 0).map((l) => l.product_id),
            }),
          { readOnly: true },
        );
      } catch (error) {
        if (error instanceof NotFoundInCompany) return notFoundError(error, "The draft wasn't changed");
        return databaseFailure("change the draft", error);
      }

      let result: UpdateResult;
      try {
        result = await userState(tenant).updateDraft({
          customerId: customer_id,
          orderedOn: ordered_on,
          lines: lines.map((l) => ({ productId: l.product_id, quantity: l.quantity })),
        });
      } catch (error) {
        return draftUnavailable("change the draft", "Make the same call again in a moment: repeating it is safe.", error);
      }
      if (result.status === "submitting") return toolError(UNFINISHED);
      if (result.status === "too_many_lines") {
        return toolError(
          `An order can have at most ${result.max} products, and this would go over. The draft wasn't changed. ` +
            "Take some off, or submit this draft and start another.",
        );
      }
      return showDraft(tenant, result.draft, "Draft updated.", "The draft WAS updated, but it can't be shown right now.");
    },
  );
}

function registerViewDraft(server: McpServer): void {
  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description:
        "Shows the user's draft order: customer, date, products, quantities, today's prices and total (in the " +
        "company's currency), and what it still needs. Use this when the user asks what is in their draft, and before " +
        "submit_draft, so they can confirm it. Changes nothing. Not for orders already placed: use list_orders.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("view_draft", "no arguments") }),
      outputSchema: DraftView,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = getTenant();
      let draft: Draft | null;
      try {
        draft = await userState(tenant).getDraft();
      } catch (error) {
        return draftUnavailable("read the draft", "Nothing was changed. Try again in a moment.", error);
      }
      return showDraft(tenant, draft, "Draft order.", "Nothing was changed.");
    },
  );
}

const ClearedDraft = z.object({
  cleared: z.boolean().describe("false if there was no draft to clear."),
  lines_removed: z.number().int(),
  order_may_exist: z.boolean().describe("true if a submit of this draft never got a clear answer: check with list_orders."),
});

function registerClearDraft(server: McpServer): void {
  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      description:
        "Throws away the user's whole draft order. It can't be undone. Use this only when the user clearly asks to " +
        "discard the draft or start over. To take one product off, use add_to_draft with quantity 0. Don't call it " +
        "after submit_draft, which clears the draft itself. It never cancels or changes an order already placed.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("clear_draft", "no arguments") }),
      outputSchema: ClearedDraft,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;

      let draft: Draft | null;
      try {
        draft = await userState(tenant).clearDraft();
      } catch (error) {
        return draftUnavailable("clear the draft", "Try again in a moment: repeating it is safe.", error);
      }
      const result = { cleared: draft !== null, lines_removed: draft?.lines.length ?? 0, order_may_exist: draft?.submitting ?? false };
      const text = !draft
        ? "There was no draft to clear."
        : `Cleared the draft (${result.lines_removed} product(s)).` +
          (draft.submitting
            ? " An earlier submit of it never got a clear answer, so its order may exist: check with list_orders and tell the user."
            : " No order was created from it.");
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    },
  );
}

const SubmittedOrder = CreatedOrder.extend({
  already_saved: z.boolean().describe("true if an earlier submit had already created this order. No second one was made."),
});

function registerSubmitDraft(server: McpServer): void {
  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      description:
        "Places the user's draft as a real order, priced at today's list prices, and then clears the draft. Use this " +
        "only after the user has seen the draft (view_draft) and clearly confirmed it. The draft needs a customer and " +
        "at least one product. Takes no arguments: to change anything, use add_to_draft first. Returns the new order " +
        "and its reference, such as SO-2025-0125, with prices in the company's currency. " +
        "If it fails without a clear answer, call submit_draft again: one draft can never become two orders. Don't " +
        "call create_order for the same order.",
      inputSchema: z.strictObject({}, { error: unknownFieldError("submit_draft", "no arguments") }),
      outputSchema: SubmittedOrder,
      // It adds an order and changes no existing one: not destructive (the
      // draft it clears has become the order). Repeating it can't add a second
      // order, unlike create_order: idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tenant = getTenant();
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const state = userState(tenant);

      // 1. Lock the draft, so what we validate is exactly what we save.
      let draft: Draft | null;
      try {
        draft = await state.beginSubmit();
      } catch (error) {
        return draftUnavailable("submit the draft", "No order was created. Try again in a moment.", error);
      }
      if (!draft) {
        return toolError(
          "There is no draft to submit. If the user just submitted one, it was placed: check with list_orders. " +
            "Otherwise start one with add_to_draft.",
        );
      }
      const { draftId, customerId, lines } = draft;

      // Only for a failure that proves no order was saved. If unlocking fails
      // too, the draft stays locked, and submitting again sorts it out.
      const unlock = () =>
        state.releaseSubmit(draftId).catch((error: unknown) => console.error("could not unlock a draft", errorSummary(error)));

      // 2. Validate. An incomplete draft can't have been saved before.
      const needed = [...(customerId === null ? ["a customer"] : []), ...(lines.length === 0 ? ["at least one product"] : [])];
      if (customerId === null || needed.length > 0) {
        await unlock();
        return toolError(`The draft isn't ready: it still needs ${needed.join(" and ")}. No order was created. Add what is missing with add_to_draft.`);
      }

      // 3. Save it, with the same code as create_order, in one transaction.
      // The draft's id goes with it, so a retry finds the order instead of adding another.
      let result: Awaited<ReturnType<typeof submitDraftOrder>>;
      try {
        result = await forTenant(
          tenant,
          (client) =>
            submitDraftOrder(client, tenant.orgId, {
              draftId,
              customerId,
              orderedOn: draft.orderedOn ?? today(),
              lines: lines.map((l) => ({ product_id: l.productId, quantity: l.quantity })),
            }),
          { readOnly: false },
        );
      } catch (error) {
        if (error instanceof NotFoundInCompany) {
          await unlock();
          return notFoundError(error, "The draft was kept and no order was created");
        }
        // The connection may have dropped after Neon committed, so we can't
        // say whether the order exists. Keep the draft locked, unedited, for a retry.
        console.error("sales database failed while trying to submit the draft", errorSummary(error));
        return toolError(
          "The sales database didn't give a clear answer, so the order may or may not have been created. The draft is " +
            "kept. Call submit_draft again in a moment: it can't create a second order. Don't use create_order for it. " +
            "If it keeps failing, tell the user the sales data service is having trouble.",
        );
      }

      // 4. Only now, with the order saved, clear the draft.
      let left = "";
      try {
        await state.finishSubmit(draftId);
      } catch (error) {
        console.error("the order was saved but its draft wasn't cleared", errorSummary(error));
        left = "\nThe order is placed, but its draft couldn't be cleared yet. Call clear_draft once before starting another.";
      }
      const { order, alreadySaved } = result;
      const lead = alreadySaved ? "This draft had already been placed, so no second order was created. It is order" : "Created order";
      return {
        content: [{ type: "text" as const, text: `${lead} ${orderText(order)}${left}` }],
        structuredContent: { ...order, already_saved: alreadySaved },
      };
    },
  );
}

/** The draft with names and prices from Neon. `ifUnavailable` says what is true of the draft if Neon can't be read. */
async function showDraft(tenant: TenantContext, draft: Draft | null, lead: string, ifUnavailable: string) {
  let view: DraftView;
  try {
    view = await forTenant(tenant, (client) => viewDraft(client, tenant.orgId, draft), { readOnly: true });
  } catch (error) {
    console.error("sales database failed while trying to show the draft", errorSummary(error));
    return toolError(`The sales database is temporarily unavailable. ${ifUnavailable} Call view_draft in a moment.`);
  }
  return { content: [{ type: "text" as const, text: draftText(view, lead) }], structuredContent: view };
}

/** Everything in words, with the ids, for clients that show the model only text. */
function draftText(view: DraftView, lead: string): string {
  if (!view.has_draft) {
    return `The user has no draft order. Start one with add_to_draft. (A draft left unchanged for ${DRAFT_TTL_HOURS} hours is cleared.)`;
  }
  const customer = view.customer ? `${view.customer.name} (customer_id ${view.customer.id})` : "not chosen yet";
  const lines = view.lines.map((l) => `- ${l.quantity} x ${l.product} (product_id ${l.product_id}) at ${l.unit_price} = ${l.amount}`);
  const next = view.submit_unfinished
    ? UNFINISHED
    : view.still_needed.length > 0
      ? `Still needed: ${view.still_needed.join("; ")}.`
      : "Ready to submit once the user confirms it.";
  return [
    `${lead} Not ordered yet.`,
    `Customer: ${customer}`,
    `Date: ${view.ordered_on ?? "the day it is submitted"}`,
    ...(lines.length > 0 ? lines : ["No products yet."]),
    `Total at today's prices: ${view.total}`,
    next,
  ].join("\n");
}
