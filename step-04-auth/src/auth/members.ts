import { z } from "zod";
import { ROLES } from "./create-auth";
import { toRole } from "./identity";
import { auth } from "./index";

/**
 * Reads a company's members from Better Auth's tables in D1.
 *
 * This lives in the auth module, not in the tool, so tools never touch the
 * auth database directly. The company ID always comes from getIdentity().
 */

export const CompanyMember = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's display name."),
  email: z.string().describe("The member's sign-in email."),
  role: z.enum(ROLES).describe("admin can manage the company; member can use it."),
  joinedAt: z.iso.datetime().describe("When they joined the company, ISO 8601 (UTC)."),
});
export type CompanyMember = z.infer<typeof CompanyMember>;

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
