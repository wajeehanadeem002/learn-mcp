import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isAllowedClientIdUrl } from "../src/auth/cimd-fetch";
import { migrateTestDatabase } from "./database";
import { signUpAndGetToken, withToken } from "./oauth";

beforeAll(migrateTestDatabase);
afterEach(() => vi.restoreAllMocks());

const CHATGPT_CLIENT_ID = "https://chatgpt.com/oauth/client.json";

describe("the CIMD fetcher", () => {
  /** Makes the network answer with `status`, and records what was asked for. */
  function networkAnswers(status: number): { calls: () => [RequestInfo | URL, RequestInit | undefined][] } {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      const headers = status >= 300 && status < 400 && status !== 304 ? { Location: "https://evil.example/client.json" } : undefined;
      return new Response(status === 200 ? '{"client_name":"ChatGPT"}' : null, { status, headers });
    });
    return { calls: () => spy.mock.calls as [RequestInfo | URL, RequestInit | undefined][] };
  }

  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      const network = networkAnswers(status);
      await expect(fetchClientMetadataResource(CHATGPT_CLIENT_ID)).rejects.toThrow(`HTTP ${status}`);
      // Asked once, with redirect following switched off, and never went to the Location.
      expect(network.calls()).toHaveLength(1);
      expect(network.calls()[0]![1]?.redirect).toBe("manual");
    });
  }

  it("lets 304 Not Modified through, so Better Auth can reuse its cached document", async () => {
    const network = networkAnswers(304);
    const response = await fetchClientMetadataResource(CHATGPT_CLIENT_ID, {
      headers: { "If-None-Match": '"v1"' },
    });
    expect(response.status).toBe(304);
    // The revalidation header reaches the network.
    const sent = new Headers(network.calls()[0]![1]?.headers);
    expect(sent.get("If-None-Match")).toBe('"v1"');
  });

  it("passes a normal 200 document through", async () => {
    networkAnswers(200);
    const response = await fetchClientMetadataResource(CHATGPT_CLIENT_ID);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ client_name: "ChatGPT" });
  });

  it("never fetches from a host that isn't on the allow-list, or over plain HTTP", async () => {
    const network = networkAnswers(200);
    await expect(fetchClientMetadataResource("https://evil.example/client.json")).rejects.toThrow("allow-list");
    await expect(fetchClientMetadataResource("http://chatgpt.com/oauth/client.json")).rejects.toThrow("allow-list");
    await expect(fetchClientMetadataResource("https://chatgpt.com:8443/oauth/client.json")).rejects.toThrow("allow-list");
    expect(network.calls()).toHaveLength(0);
  });

  it("only sends GET and HEAD", async () => {
    networkAnswers(200);
    await expect(fetchClientMetadataResource(CHATGPT_CLIENT_ID, { method: "POST" })).rejects.toThrow("GET and HEAD");
  });

  it("allow-lists exactly the known AI apps", () => {
    expect(isAllowedClientIdUrl("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe(true);
    expect(isAllowedClientIdUrl(CHATGPT_CLIENT_ID)).toBe(true);
    expect(isAllowedClientIdUrl("https://chatgpt.com.evil.example/client.json")).toBe(false);
    expect(isAllowedClientIdUrl("https://user@chatgpt.com/client.json")).toBe(false);
    expect(isAllowedClientIdUrl("not a url")).toBe(false);
  });
});

/** Calls Better Auth's endpoints from one fixed IP and origin, like one browser. */
function authRequest(path: string, init: RequestInit & { ip?: string; origin?: string } = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", init.ip ?? "192.0.2.10");
  headers.set("Origin", init.origin ?? "http://localhost");
  return exports.default.fetch(new Request(`http://localhost${path}`, { ...init, headers, redirect: "manual" }));
}

describe("password guessing", () => {
  it("is rate limited per IP address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const response = await authRequest("/api/auth/sign-in/email", {
        method: "POST",
        ip: "192.0.2.77",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "nobody@example.com", password: `wrong-password-${i}` }),
      });
      statuses.push(response.status);
    }
    // The first tries are just wrong passwords; then the IP is told to wait.
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("cross-site requests (CORS and CSRF)", () => {
  it("gives a foreign website no CORS permission on /mcp or the auth endpoints", async () => {
    for (const path of ["/mcp", "/api/auth/oauth2/token", "/api/auth/sign-in/email"]) {
      const response = await authRequest(path, {
        method: "OPTIONS",
        origin: "https://evil.example",
        headers: { "Access-Control-Request-Method": "POST" },
      });
      expect(response.headers.get("Access-Control-Allow-Origin"), path).toBeNull();
    }
  });

  it("refuses a sign-up posted from a foreign website", async () => {
    const response = await authRequest("/api/auth/sign-up/email", {
      method: "POST",
      origin: "https://evil.example",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "CSRF", email: "csrf@example.com", password: "correct-horse-battery" }),
    });
    expect(response.status).toBe(403);
  });
});

describe("redirect URIs and PKCE", () => {
  async function registerClient(redirectUris: string[]): Promise<{ status: number; clientId?: string }> {
    const response = await authRequest("/api/auth/oauth2/register", {
      method: "POST",
      ip: `198.51.100.${redirectUris.length}`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Redirect test",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
    });
    const body = (await response.json()) as { client_id?: string };
    return { status: response.status, clientId: body.client_id };
  }

  it("refuses unsafe redirect URIs at registration", async () => {
    for (const uri of ["http://evil.example/cb", "javascript:alert(1)", "https://good.example/cb#fragment"]) {
      expect((await registerClient([uri])).status, uri).toBe(400);
    }
  });

  it("sends the browser only to the exact registered redirect URI, and requires S256 PKCE", async () => {
    const { clientId } = await registerClient(["https://good.example/cb"]);
    const authorize = async (params: Record<string, string>): Promise<string> => {
      const query = new URLSearchParams({
        response_type: "code",
        client_id: clientId!,
        state: "s",
        scope: "openid",
        resource: "http://localhost/mcp",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
        ...params,
      });
      const response = await authRequest(`/api/auth/oauth2/authorize?${query}`, {
        headers: { "Sec-Fetch-Mode": "navigate", Accept: "text/html" },
      });
      return response.headers.get("Location") ?? ((await response.json()) as { url: string }).url;
    };

    expect(await authorize({ redirect_uri: "https://good.example/cb" })).toContain("/sign-in?");
    for (const wrong of ["https://evil.example/cb", "https://good.example/cb/more", "https://good.example/cb?x=1"]) {
      // Not sent to the wrong address: an error page on our own server instead.
      expect(await authorize({ redirect_uri: wrong }), wrong).toContain("/api/auth/error?error=invalid_redirect");
    }
    const noPkce = await authorize({ redirect_uri: "https://good.example/cb", code_challenge: "", code_challenge_method: "" });
    expect(noPkce).toContain("error=invalid_request");
    const plainPkce = await authorize({ redirect_uri: "https://good.example/cb", code_challenge_method: "plain" });
    expect(plainPkce).toContain("error=invalid_request");
  });
});

describe("token checks on /mcp", () => {
  const listTools = (token: string) =>
    exports.default.fetch(
      withToken(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            Host: "localhost",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/list",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "security-test", version: "1.0.0" },
              },
            },
          }),
        }),
        token,
      ),
    );
  const b64url = (value: unknown) =>
    btoa(JSON.stringify(value)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

  it("accepts the real access token but refuses the ID token, a forged token and a tampered one", async () => {
    const user = await signUpAndGetToken("Token Checker");
    expect((await listTools(user.accessToken)).status).toBe(200);

    // An ID token is signed by the same key but meant for the client (its audience), not for /mcp.
    expect(user.idToken).not.toBe("");
    expect((await listTools(user.idToken)).status).toBe(401);

    const [header, payload, signature] = user.accessToken.split(".");
    const claims = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/"))) as Record<string, unknown>;
    // "alg: none", with no signature at all.
    expect((await listTools(`${b64url({ alg: "none", typ: "at+jwt" })}.${payload}.`)).status).toBe(401);
    // A real signature over a payload that now names another company.
    const tampered = `${header}.${b64url({ ...claims, "stockroom/org_id": "someone-elses-company" })}.${signature}`;
    expect((await listTools(tampered)).status).toBe(401);
  });
});
