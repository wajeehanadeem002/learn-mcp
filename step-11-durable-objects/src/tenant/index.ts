/**
 * The tenant module: the only place that decides which company a request acts
 * for and where its data lives, and the only source of names that carry the
 * company. See TENANCY.md.
 */
export {
  TIERS,
  TenantContext,
  companyDatabaseUnavailableResponse,
  getTenant,
  notAMemberResponse,
  resolveTenant,
  toRole,
  type Tier,
} from "./context";
export { SHARED_DATABASE, TenantDatabaseUnavailable, hyperdriveFor } from "./databases";
export { TenantEnvelope, tenantKey, tenantObjectName, toEnvelope } from "./helpers";
export { type TenantRoute, routeFor } from "./router";
