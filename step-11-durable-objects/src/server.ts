import { McpServer } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerDraftTools } from "./tools/draft-order";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerGetCompanySettings, registerUpdateCompanySettings } from "./tools/company-settings";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerInviteMember, registerRemoveMember } from "./tools/manage-members";
import { registerListOrders } from "./tools/list-orders";
import { registerFindProducts } from "./tools/find-products";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerOpenOrderForm } from "./tools/open-order-form";
import { registerUpdateCompanyPlaybook } from "./tools/update-company-playbook";
import { registerSkills } from "./skills";
import { registerWidgetResources } from "./widgets";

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
    name: "learn-mcp-step-11",
    version: "1.0.0",
  });

  // Sales tools that only read, each scoped to the caller's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListOrders(server);
  registerGetSalesSummary(server);
  // Search by meaning: the company's policies and catalog, cited or abstained.
  registerSearchSalesPolicy(server);
  registerFindProducts(server);
  // A new order, in one transaction, and the form that places one.
  registerCreateOrder(server);
  registerOpenOrderForm(server);
  // An order built over several messages. The draft is kept in the user's own
  // Durable Object (src/state), never in this server, which lives for one request.
  registerDraftTools(server);
  // The MCP Apps screens (ui:// resources) that list_orders, get_sales_summary
  // and open_order_form point to. Hosts without MCP Apps ignore them.
  registerWidgetResources(server);
  // The company: which ones the user is in, its settings, its members.
  registerListMyCompanies(server);
  registerGetCompanySettings(server);
  // Admins only: each tool checks the caller's current role itself.
  registerUpdateCompanySettings(server);
  registerListCompanyMembers(server);
  registerInviteMember(server);
  registerRemoveMember(server);
  registerAddPolicyDocument(server);
  registerUpdateCompanyPlaybook(server);
  // Skills over MCP: the shared monthly-sales-review skill and the caller's
  // own company-playbook skill. Clients without the extension see the skill
  // files as ordinary resources, and every tool above still works without them.
  registerSkills(server);

  return server;
}
