import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

/**
 * How the auth server fetches a client's Client ID Metadata Document (CIMD).
 *
 * With CIMD, an AI app's client_id is an HTTPS URL (ChatGPT's is
 * https://chatgpt.com/oauth/client.json). Our server fetches that URL to learn
 * the app's name and redirect URIs. Fetching a URL that a stranger chose is a
 * classic server-side request forgery (SSRF) risk, so Better Auth asks the
 * transport to resolve DNS once, refuse private addresses and pin the
 * connection. Node can do that; a Worker's fetch() can't pin an address.
 *
 * So this Worker fetches ONLY from hosts on an allow-list of AI apps we know.
 * Any other client registers through Dynamic Client Registration instead.
 * Add a host here only after checking where that client publishes its document.
 */
export const CIMD_ALLOWED_HOSTS: ReadonlySet<string> = new Set(["claude.ai", "claude.com", "chatgpt.com"]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** True if this client_id URL is HTTPS, on the default port, on an allow-listed host. */
export function isAllowedClientIdUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.protocol === "https:" && url.port === "" && url.username === "" && CIMD_ALLOWED_HOSTS.has(url.hostname);
}

/**
 * The transport Better Auth's cimd() plugin calls for metadata documents (and
 * any jwks_uri they name). Better Auth adds its own timeout, a 5 KB size limit,
 * JSON and schema checks; this function adds the network rules.
 */
export const fetchClientMetadataResource: ClientMetadataResourceFetch = async (input, init) => {
  const request = new Request(input, init);
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("The CIMD transport supports only GET and HEAD.");
  }
  if (!isAllowedClientIdUrl(request.url)) {
    throw new TypeError(`Metadata host is not on the allow-list: ${new URL(request.url).hostname}`);
  }

  const signal = init?.signal ?? request.signal;
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method,
      // Carries If-None-Match / If-Modified-Since, so a cached document can be
      // revalidated with a 304 instead of downloaded again.
      headers: request.headers,
      // Never follow a redirect: it could send us to a host we didn't approve.
      redirect: "manual",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      // This code tells Better Auth the timeout is temporary, not a bad client.
      throw Object.assign(new TypeError("Metadata request aborted", { cause: error }), {
        code: "ERR_CIMD_REQUEST_ABORTED",
      });
    }
    throw error;
  }

  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel();
    throw new TypeError(`Metadata document fetch was redirected (HTTP ${response.status}); redirects are refused.`);
  }
  // 200 and 304 Not Modified pass through; Better Auth rejects anything else.
  return response;
};
