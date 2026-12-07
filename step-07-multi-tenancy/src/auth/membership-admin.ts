import { env } from "cloudflare:workers";
import { ROLES } from "./create-auth";
import { auth } from "./index";
import { type TenantContext, toRole } from "../tenant/context";

/**
 * Inviting and removing company members, for the invite_member and
 * remove_member tools.
 *
 * Better Auth's organization plugin has endpoints for this, but they expect a
 * signed-in BROWSER session (a cookie), and an MCP call carries the
 * connector's OAuth access token instead. So these functions write through
 * Better Auth's own database adapter, to the same tables in the same shape
 * the plugin uses, inside the tenant context:
 *
 *   - the company is always ctx.orgId, from the verified token;
 *   - the caller's admin role was checked by the tool, from the member table,
 *     for this request (the plugin's own role check never runs here).
 *
 * The invitee accepts on the server's /invitations page, signed in, through
 * the plugin's accept-invitation endpoint. That endpoint accepts only for a
 * signed-in user whose email matches the invitation AND is verified
 * (requireEmailVerificationOnInvitation in create-auth.ts). This server sends
 * no email, so an operator verifies an address by hand after checking who the
 * person is (`npm run user:verify-email`); see TENANCY.md, section 9.
 */

/** How long an invitation can be accepted for. */
export const INVITATION_DAYS = 7;

export type Role = (typeof ROLES)[number];

type UserRow = { id: string; email: string; name: string };
type MemberRow = { id: string; userId: string; role: string };
type InvitationRow = { id: string; email: string; role: string | null; status: string; expiresAt: Date };

/** Emails are compared lower-cased, as the plugin does. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Where the invitee goes to accept: a page on this server, not an email link. */
export function acceptUrl(): string {
  return `${env.BETTER_AUTH_URL}/invitations`;
}

export type InviteResult =
  | { status: "already_member"; email: string; role: Role }
  | { status: "invited" | "already_invited"; email: string; role: Role; invitationId: string; expiresAt: string };

/**
 * Invites an email to the caller's company with a role. Calling it again for
 * the same email returns the pending invitation (with its role and expiry
 * refreshed) instead of making a second one, so the tool is idempotent.
 */
export async function inviteMember(ctx: TenantContext, rawEmail: string, role: Role): Promise<InviteResult> {
  const { adapter } = await auth.$context;
  const email = normalizeEmail(rawEmail);

  // Already in the company? Then there is nothing to invite.
  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  if (user) {
    const member = await adapter.findOne<MemberRow>({
      model: "member",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "userId", value: user.id },
      ],
    });
    if (member) return { status: "already_member", email, role: toRole(member.role) };
  }

  const expiresAt = new Date(Date.now() + INVITATION_DAYS * 24 * 60 * 60 * 1000);
  const pending = (
    await adapter.findMany<InvitationRow>({
      model: "invitation",
      where: [
        { field: "organizationId", value: ctx.orgId },
        { field: "email", value: email },
        { field: "status", value: "pending" },
      ],
    })
  )[0];

  if (pending) {
    await adapter.update({
      model: "invitation",
      where: [{ field: "id", value: pending.id }],
      update: { role, expiresAt, inviterId: ctx.userId },
    });
    return { status: "already_invited", email, role, invitationId: pending.id, expiresAt: expiresAt.toISOString() };
  }

  const created = await adapter.create<Record<string, unknown>, InvitationRow>({
    model: "invitation",
    data: {
      organizationId: ctx.orgId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: new Date(),
      inviterId: ctx.userId,
    },
  });
  return { status: "invited", email, role, invitationId: created.id, expiresAt: expiresAt.toISOString() };
}

export type RemoveResult =
  | { status: "removed"; email: string; revokedConnections: number }
  | { status: "not_a_member" }
  | { status: "is_caller" };

/**
 * Removes a member from the caller's company.
 *
 * The member row is what /mcp checks on every request, so deleting it is
 * enough for the removed person's very next call to be refused (403), even
 * with an access token that hasn't expired. As well, their connections to
 * this company are revoked (refresh tokens and consents with this company
 * as referenceId), so no AI app can quietly get a new token for it, and any
 * pending invitation to this company for their email is cancelled, so they
 * can't simply accept an old one again.
 */
export async function removeMember(ctx: TenantContext, rawEmail: string): Promise<RemoveResult> {
  const { adapter } = await auth.$context;
  const email = normalizeEmail(rawEmail);

  const user = await adapter.findOne<UserRow>({ model: "user", where: [{ field: "email", value: email }] });
  // The same answer for "no such account" and "not in this company": an
  // admin learns nothing about people outside their company.
  if (!user) return { status: "not_a_member" };
  if (user.id === ctx.userId) return { status: "is_caller" };

  const member = await adapter.findOne<MemberRow>({
    model: "member",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "userId", value: user.id },
    ],
  });
  if (!member) return { status: "not_a_member" };

  // Access first: the member row is what every request checks.
  await adapter.delete({ model: "member", where: [{ field: "id", value: member.id }] });

  // Then this company's connections for that user, and only this company's:
  // their other companies are none of this admin's business.
  const forThisCompany = [
    { field: "userId", value: user.id },
    { field: "referenceId", value: ctx.orgId },
  ];
  const now = new Date();
  const revokedConnections = await adapter.updateMany({
    model: "oauthRefreshToken",
    where: forThisCompany,
    update: { revoked: now },
  });
  await adapter.updateMany({ model: "oauthAccessToken", where: forThisCompany, update: { revoked: now } });
  await adapter.deleteMany({ model: "oauthConsent", where: forThisCompany });
  await adapter.updateMany({
    model: "invitation",
    where: [
      { field: "organizationId", value: ctx.orgId },
      { field: "email", value: email },
      { field: "status", value: "pending" },
    ],
    update: { status: "canceled" },
  });

  return { status: "removed", email, revokedConnections };
}
