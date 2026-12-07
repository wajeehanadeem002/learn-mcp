import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerGetCompanySettings, registerUpdateCompanySettings } from "./tools/company-settings";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerInviteMember, registerRemoveMember } from "./tools/manage-members";
import { registerListOrders } from "./tools/list-orders";

/**
 * Builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this factory on every request, so nothing here is
 * shared between calls or between users. Business data lives in Neon and
 * sign-in data in D1; each tool opens its own short connection, never one kept
 * in a variable: another copy of the Worker may answer the next call.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-07",
    version: "1.0.0",
  });

  // Sales tools that only read, each scoped to the caller's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  // The one tool that writes: a new order, in one transaction.
  registerCreateOrder(server);
  // The company: which ones the user is in, its settings, its members.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  // Admins only: each tool checks the caller's current role itself.
  registerUpdateCompanySettings(server);
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);

  return server;
}
