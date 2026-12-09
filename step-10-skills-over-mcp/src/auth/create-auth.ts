import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth, type AuthContext, type BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource, isAllowedClientIdUrl } from "./cimd-fetch";

/**
 * The access-token claim that carries the company (tenant) the user chose when
 * they connected. Namespaced, so it can never clash with a standard JWT claim.
 * The /mcp guard reads the company from here and nowhere else.
 */
export const ORG_CLAIM = "stockroom/org_id";

/** The roles a company member can have. The person who creates a company is its admin. */
export const ROLES = ["member", "admin"] as const;

export type AuthConfig = {
  /** Where Better Auth keeps its tables: the D1 binding in the Worker, a local SQLite file for the CLI. */
  database: BetterAuthOptions["database"];
  /** Signs session cookies and encrypts the JWT signing key at rest. Never commit it. */
  secret: string;
  /** This Worker's public origin, e.g. https://learn-mcp-step-10.<subdomain>.workers.dev */
  baseURL: string;
};

type Membership = { organizationId: string; role: string };
/** The database calls the hooks need, from Better Auth's own adapter. */
type Adapter = Pick<AuthContext["adapter"], "findMany" | "findOne" | "updateMany">;

/**
 * Builds the Better Auth instance. It is a function, not a module-level object,
 * so the Worker can build it from its bindings (src/auth/index.ts) and the
 * schema CLI can build the same config against a local SQLite file
 * (auth.cli.ts) without importing anything Cloudflare-only.
 */
export function createAuth(config: AuthConfig) {
  const auth = betterAuth({
    // Better Auth's tables (user, session, account, organization, member,
    // jwks, OAuth clients, consents, tokens) live in this database.
    database: config.database,
    secret: config.secret,
    baseURL: config.baseURL,
    // All of Better Auth's own endpoints live under /api/auth/*. The discovery
    // documents clients look for are at the root /.well-known/* paths;
    // src/index.ts sends both to auth.handler.
    basePath: "/api/auth",

    // How a person proves who they are on our sign-in page. Email and
    // password needs no third-party app or email service. Email verification
    // is off because this step has no way to send mail; turn it on before
    // real customers sign up.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: false,
    },

    // Behind Cloudflare, the caller's real IP is in cf-connecting-ip (set by
    // Cloudflare itself, so a client can't fake it). Better Auth uses it for
    // rate limiting and to record where a session came from.
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    // Slow down password guessing and registration spam. Better Auth turns
    // this on only when NODE_ENV is "production", which a Worker never sets,
    // so it was OFF on the deployed server: turn it on explicitly. Counts go
    // in D1 (the rateLimit table), not memory, because every Worker isolate
    // has its own memory and an attacker's requests are spread across many.
    // Built-in rules already cap sign-in and sign-up at 3 tries per 10 seconds
    // per IP; registration gets its own cap below.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        "/oauth2/register": { window: 60, max: 10 },
      },
    },

    // The JWT plugin's /token endpoint hands a browser session a JWT. Our MCP
    // clients get tokens from the OAuth token endpoint instead, so switch it off.
    disabledPaths: ["/token"],

    databaseHooks: {
      user: {
        create: {
          // "Create a personal company on a user's first sign-in": every new
          // user gets a company of their own, so they always have a tenant.
          after: async (user) => {
            await createPersonalCompany(user.id, user.name || user.email);
          },
        },
      },
      session: {
        create: {
          // Every new session starts with a company selected (the user's
          // oldest membership), so the sign-in flow always has one to offer.
          before: async (session) => {
            const memberships = await listMemberships(session.userId);
            return {
              data: { ...session, activeOrganizationId: memberships[0]?.organizationId ?? null },
            };
          },
        },
      },
    },

    plugins: [
      // Signing keys. mcp() issues access tokens as JWTs signed with this
      // plugin's key and publishes the public key at /api/auth/jwks, so the
      // /mcp endpoint can check a token without a database lookup.
      // disableSettingJwtHeader: don't also hand browsers a JWT on every
      // session request; only OAuth clients need tokens.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. creatorRole: whoever creates a
      // company becomes its admin, so with "member" there are exactly the two
      // roles this step needs.
      // requireEmailVerificationOnInvitation: an invitation is accepted only by
      // a signed-in user whose email matches it (the plugin always checks
      // that) AND is verified. This server sends no email, so anyone could
      // sign up with an address they don't own; until an operator has verified
      // it (`npm run user:verify-email`), it can't take up an invitation.
      // See TENANCY.md, section 9.
      organization({ creatorRole: "admin", requireEmailVerificationOnInvitation: true }),

      // The OAuth 2.1 authorization server for MCP. It is the whole OAuth
      // provider, so oauthProvider() is not added separately.
      mcp({
        // The MCP endpoint this server protects (RFC 8707 resource / RFC 9728).
        // Tokens are issued with this exact audience, and /mcp rejects any
        // token minted for something else.
        resource: `${config.baseURL}/mcp`,

        // Our own pages (src/auth/pages.ts) that the authorize endpoint sends
        // the browser to: sign in, then approve the AI app's access.
        loginPage: "/sign-in",
        consentPage: "/consent",

        // What a token can be asked for: who the user is (openid, profile,
        // email) and offline_access, which lets Claude or ChatGPT refresh the
        // token instead of making the user sign in again every hour.
        scopes: ["openid", "profile", "email", "offline_access"],

        // Only the sign-in flow a person takes part in, plus refresh. No
        // client_credentials: every token must belong to a signed-in user.
        grantTypes: ["authorization_code", "refresh_token"],

        // Dynamic Client Registration (RFC 7591), kept only as the fallback the
        // MCP spec still allows for clients that don't use CIMD (the MCP
        // Inspector, older clients, any host not on the CIMD allow-list).
        // Unauthenticated, because an AI app registers before anyone signs in;
        // a registered client can still do nothing until a user signs in and
        // consents.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // The most a dynamically registered or discovered client may ask for.
        clientRegistrationDefaultScopes: ["openid", "profile", "email", "offline_access"],
        // A client that registers without saying what it is counts as a
        // desktop ("native") app when its callback is on localhost, as with the
        // MCP Inspector, Cursor and Claude Code; otherwise as a web app, whose
        // callbacks must be HTTPS. Without this, local tools can't register.
        clientRegistrationDefaultApplicationType: "infer",

        // After sign-in and before consent: pick the company this connection
        // is for. Only users in 2+ companies see the picker page.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await listMemberships(user.id);
            if (memberships.length <= 1) return false;
            // Back from the picker: let them through only if the company they
            // picked really is one of theirs. Otherwise show the picker again.
            if (isContinuation) {
              const chosen = activeOrganizationOf(session);
              return !memberships.some((m) => m.organizationId === chosen);
            }
            return true;
          },
          // The consent (and every token issued under it) is stored against
          // this company ID, which becomes `referenceId` below.
          consentReferenceId: async ({ user, session }) => {
            const memberships = await listMemberships(user.id);
            const chosen = activeOrganizationOf(session);
            if (chosen && memberships.some((m) => m.organizationId === chosen)) return chosen;
            if (memberships.length === 1) return memberships[0]!.organizationId;
            throw new APIError("FORBIDDEN", { message: "Choose a company before connecting." });
          },
        },

        // Put the chosen company in the access token. Runs on every token
        // issue AND refresh, so a user removed from the company stops getting
        // tokens for it. The role is NOT put in the token: /mcp looks it up on
        // every request, so a demotion counts on the next call.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};
          if (!referenceId || !(await findMembership(user.id, referenceId))) {
            throw new APIError("FORBIDDEN", { message: "You are not a member of this company." });
          }
          return { [ORG_CLAIM]: referenceId };
        },
      }),

      // Client ID Metadata Documents: the preferred way, in the 2026-07-28
      // spec, for an AI app to identify itself. Its client_id is an HTTPS URL
      // to a JSON document describing it, so it doesn't need to register.
      cimd({
        fetchClientMetadataResource,
        // Apply the MCP 2026-07-28 rules: client_name and redirect_uris required.
        metadataProfile: "mcp-2026-07-28",
        // Fetch only from AI apps on our allow-list (see cimd-fetch.ts).
        isMetadataDocumentUrlAllowed: (clientIdUrl) => isAllowedClientIdUrl(clientIdUrl),
      }),
    ],
  });

  // Helpers used by the hooks above. Their return types are written out so
  // TypeScript doesn't try to infer `auth`'s type from code that uses `auth`.
  async function adapter(): Promise<Adapter> {
    return (await auth.$context).adapter;
  }

  async function listMemberships(userId: string): Promise<Membership[]> {
    return (await adapter()).findMany<Membership>({
      model: "member",
      where: [{ field: "userId", value: userId }],
      sortBy: { field: "createdAt", direction: "asc" },
    });
  }

  async function findMembership(userId: string, organizationId: string): Promise<Membership | null> {
    return (await adapter()).findOne<Membership>({
      model: "member",
      where: [
        { field: "userId", value: userId },
        { field: "organizationId", value: organizationId },
      ],
    });
  }

  async function createPersonalCompany(userId: string, displayName: string): Promise<void> {
    const company = await auth.api.createOrganization({
      // userId (server-side only) makes this user the creator, so the admin.
      body: { name: `${displayName}'s company`, slug: `personal-${crypto.randomUUID()}`, userId },
    });
    if (!company) return;
    // Better Auth runs this hook after the sign-up's first session is saved,
    // so that session was created before the company existed. Select the new
    // company on it now. (Later sessions get it from the session hook above.)
    await (await adapter()).updateMany({
      model: "session",
      where: [
        { field: "userId", value: userId },
        { field: "activeOrganizationId", value: null },
      ],
      update: { activeOrganizationId: company.id },
    });
  }

  return auth;
}

/** The company selected on a session, if any. */
function activeOrganizationOf(session: Record<string, unknown>): string | undefined {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value !== "" ? value : undefined;
}

export type Auth = ReturnType<typeof createAuth>;
