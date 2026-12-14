import { z } from "zod";
import { ROLES } from "./create-auth";
import { toRole } from "../tenant/context";
import { auth } from "./index";

/**
 * Reads a company's members from Better Auth's tables in D1.
 *
 * This lives in the auth module, not in the tool, so tools never touch the
 * auth database directly. The company ID always comes from getTenant().
 */

export const CompanyMember = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's sign-in email."),
  role: z.enum(ROLES).describe("admin can manage the company; member can use it."),
  joinedAt: z.iso.datetime().describe("When they joined the company, ISO 8601 (UTC)."),
});
export type CompanyMember = z.infer<typeof CompanyMember>;

export const MyCompany = z.object({
  name: z.string().describe("The company's name."),
  role: z.enum(ROLES).describe("The user's role in that company."),
  current: z.boolean().describe("true for the company this connection works with."),
});
export type MyCompany = z.infer<typeof MyCompany>;

/**
 * The companies a user belongs to, oldest membership first, marking the one
 * this connection is for. Only the user's own memberships are read: the user
 * ID comes from the verified token, never from tool input.
 */
export async function listUserCompanies(userId: string, currentOrgId: string): Promise<MyCompany[]> {
  const { adapter } = await auth.$context;
  const memberships = await adapter.findMany<{ organizationId: string; role: string }>({
    model: "member",
    where: [{ field: "userId", value: userId }],
    sortBy: { field: "createdAt", direction: "asc" },
    limit: 100,
  });
  if (memberships.length === 0) return [];
  const companies = await adapter.findMany<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", operator: "in", value: memberships.map((m) => m.organizationId) }],
  });
  const names = new Map(companies.map((c) => [c.id, c.name]));
  return memberships.flatMap((m): MyCompany[] => {
    const name = names.get(m.organizationId);
    if (name === undefined) return [];
    return [{ name, role: toRole(m.role), current: m.organizationId === currentOrgId }];
  });
}

type MemberRow = { userId: string; role: string; createdAt: Date };
type UserRow = { id: string; name: string; email: string };

/** One page of a company's members, oldest first, plus whether more exist. */
export async function listCompanyMembers(
  orgId: string,
  options: { limit: number; offset: number },
): Promise<{ members: CompanyMember[]; hasMore: boolean }> {
  const { adapter } = await auth.$context;

  // Ask for one extra row, so we know whether another page exists.
  const rows = await adapter.findMany<MemberRow>({
    model: "member",
    where: [{ field: "organizationId", value: orgId }],
    sortBy: { field: "createdAt", direction: "asc" },
    limit: options.limit + 1,
    offset: options.offset,
  });
  const page = rows.slice(0, options.limit);
  if (page.length === 0) return { members: [], hasMore: false };

  const users = await adapter.findMany<UserRow>({
    model: "user",
    where: [{ field: "id", operator: "in", value: page.map((m) => m.userId) }],
  });
  const byId = new Map(users.map((u) => [u.id, u]));

  const members = page.flatMap((m): CompanyMember[] => {
    const user = byId.get(m.userId);
    // A member row whose user is gone is skipped rather than shown half-empty.
    if (!user) return [];
    return [
      {
        userId: m.userId,
        name: user.name,
        email: user.email,
        role: toRole(m.role),
        joinedAt: new Date(m.createdAt).toISOString(),
      },
    ];
  });
  return { members, hasMore: rows.length > options.limit };
}
