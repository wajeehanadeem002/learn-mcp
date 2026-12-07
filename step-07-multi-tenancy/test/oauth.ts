import { exports } from "cloudflare:workers";

/**
 * Test helper: gets a real access token the way Claude or ChatGPT does, by
 * running the whole OAuth flow against the Worker:
 *
 *   register a client (DCR) -> authorize with PKCE -> create an account on
 *   our sign-in page -> consent -> exchange the code for tokens.
 *
 * No shortcut that mints tokens by hand, so a change that breaks sign-in
 * breaks these tests too.
 */

const BASE = "http://localhost";
const REDIRECT_URI = "http://127.0.0.1:33418/callback";

export type SignedIn = {
  accessToken: string;
  /** The OpenID Connect ID token (for the client, never valid on /mcp), when the flow asked for openid. */
  idToken: string;
  userId: string;
  orgId: string;
  email: string;
  /** Sends a request to the Worker with this user's session cookie (for Better Auth's own endpoints). */
  withSession: (path: string, init?: RequestInit) => Promise<Response>;
  /** Attempts the same OAuth refresh grant a connected client uses. */
  refresh: () => Promise<Response>;
};

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function randomOctet(): number {
  return crypto.getRandomValues(new Uint8Array(1))[0]!;
}

function claimsOf(jwt: string): Record<string, unknown> {
  const payload = jwt.split(".")[1]!;
  return JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
}

/**
 * @param options.forMcp  false asks for a token WITHOUT naming this server's
 *   /mcp as the resource, like a client asking for a token for something else.
 */
export async function signUpAndGetToken(name: string, options: { forMcp?: boolean } = {}): Promise<SignedIn> {
  const forMcp = options.forMcp ?? true;
  const cookies = new Map<string, string>();
  // Each test user comes from their own IP address, as real users do. Better
  // Auth's rate limits count per IP, so without this every test would share
  // one counter and hit the sign-up limit. Cloudflare sets this header itself.
  const ip = `10.${randomOctet()}.${randomOctet()}.${randomOctet()}`;
  const send = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set("Origin", BASE);
    headers.set("cf-connecting-ip", ip);
    if (cookies.size) headers.set("Cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await exports.default.fetch(new Request(`${BASE}${path}`, { ...init, headers, redirect: "manual" }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const at = pair!.indexOf("=");
      cookies.set(pair!.slice(0, at), pair!.slice(at + 1));
    }
    return response;
  };
  const json = { "Content-Type": "application/json", Accept: "application/json" };
  const nextUrl = async (response: Response): Promise<URL> =>
    new URL(response.headers.get("Location") ?? ((await response.json()) as { url: string }).url, BASE);

  // 1. Register a client, as an MCP client without CIMD would.
  const registered = (await (
    await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    })
  ).json()) as { client_id: string };

  // 2. Authorize with PKCE, for this server's /mcp resource.
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (forMcp) query.set("resource", `${BASE}/mcp`);
  const signInPage = await nextUrl(
    await send(`/api/auth/oauth2/authorize?${query}`, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } }),
  );

  // 3. Create an account on the sign-in page (this also creates the personal company).
  const email = `${name.toLowerCase().replaceAll(" ", "-")}-${crypto.randomUUID()}@example.com`;
  const consentPage = await nextUrl(
    await send("/api/auth/sign-up/email", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name, email, password: "correct-horse-battery", oauth_query: signInPage.search.slice(1) }),
    }),
  );

  // 4. Consent.
  const callback = await nextUrl(
    await send("/api/auth/oauth2/consent", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
    }),
  );

  // 5. Exchange the code for tokens.
  const tokenRequest = new URLSearchParams({
    grant_type: "authorization_code",
    code: callback.searchParams.get("code") ?? "",
    redirect_uri: REDIRECT_URI,
    client_id: registered.client_id,
    code_verifier: verifier,
  });
  if (forMcp) tokenRequest.set("resource", `${BASE}/mcp`);
  const tokens = (await (
    await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: tokenRequest,
    })
  ).json()) as { access_token: string; id_token?: string; refresh_token?: string };

  // Without a resource, the token may be opaque (not a JWT), so there are no claims to read.
  const claims = forMcp ? claimsOf(tokens.access_token) : {};
  return {
    accessToken: tokens.access_token,
    idToken: tokens.id_token ?? "",
    userId: String(claims.sub ?? ""),
    orgId: String(claims["stockroom/org_id"] ?? ""),
    email,
    withSession: send,
    refresh: () => send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token ?? "",
        client_id: registered.client_id,
        ...(forMcp ? { resource: `${BASE}/mcp` } : {}),
      }),
    }),
  };
}

/**
 * Connects an already signed-in user to ONE of their companies, the way a
 * person in 2+ companies does: authorize with their browser session, choose
 * the company on /select-company, consent, exchange the code. Returns the new
 * access token, which speaks for `orgId`.
 */
export async function connectToCompany(user: SignedIn, orgId: string): Promise<string> {
  return (await connectWithRefresh(user, orgId)).accessToken;
}

/**
 * Like connectToCompany, but also returns `refresh`, which uses the refresh
 * grant an AI app uses to stay connected. It keeps the newest refresh token
 * (they rotate), so each call is a genuine, valid-looking refresh attempt.
 */
export async function connectWithRefresh(
  user: SignedIn,
  orgId: string,
): Promise<{ accessToken: string; refresh: () => Promise<{ ok: boolean; accessToken?: string }> }> {
  const send = user.withSession;
  const json = { "Content-Type": "application/json", Accept: "application/json" };
  const nextUrl = async (response: Response): Promise<URL> => {
    const location = response.headers.get("Location");
    if (location) return new URL(location, BASE);
    const body = (await response.json()) as { url?: string; message?: string };
    if (!body.url) throw new Error(`No next URL (${response.status}): ${body.message ?? JSON.stringify(body)}`);
    return new URL(body.url, BASE);
  };

  const registered = (await (
    await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: json,
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    })
  ).json()) as { client_id: string };

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: registered.client_id,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
  // Already signed in, and in 2+ companies: the server sends the browser to the picker.
  const picker = await nextUrl(
    await send(`/api/auth/oauth2/authorize?${query}`, { headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" } }),
  );
  if (picker.pathname !== "/select-company") throw new Error(`Expected the company picker, got ${picker.pathname}`);
  const oauthQuery = picker.search.slice(1);

  // What the picker page does when the user clicks a company.
  const chosen = await send("/api/auth/organization/set-active", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ organizationId: orgId, oauth_query: oauthQuery }),
  });
  if (!chosen.ok) throw new Error(`set-active failed: ${chosen.status}`);
  const consentPage = await nextUrl(
    await send("/api/auth/oauth2/continue", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ postLogin: true, oauth_query: oauthQuery }),
    }),
  );
  const callback = await nextUrl(
    await send("/api/auth/oauth2/consent", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ accept: true, oauth_query: consentPage.search.slice(1) }),
    }),
  );
  const tokens = (await (
    await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: callback.searchParams.get("code") ?? "",
        redirect_uri: REDIRECT_URI,
        client_id: registered.client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    })
  ).json()) as { access_token?: string; refresh_token?: string };
  if (!tokens.access_token) throw new Error("No access token");
  if (claimsOf(tokens.access_token)["stockroom/org_id"] !== orgId) throw new Error("The token is for another company");

  let refreshToken = tokens.refresh_token ?? "";
  const refresh = async (): Promise<{ ok: boolean; accessToken?: string }> => {
    const response = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: registered.client_id,
        resource: `${BASE}/mcp`,
      }),
    });
    const body = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string };
    if (!response.ok || !body.access_token) return { ok: false };
    if (body.refresh_token) refreshToken = body.refresh_token;
    return { ok: true, accessToken: body.access_token };
  };
  return { accessToken: tokens.access_token, refresh };
}

/** Adds the bearer token to a request, as an MCP client does on every call. */
export function withToken(request: Request, accessToken: string): Request {
  const authorized = new Request(request);
  authorized.headers.set("Authorization", `Bearer ${accessToken}`);
  return authorized;
}
