/**
 * The three pages a person sees while Claude or ChatGPT connects to this server:
 *
 *   /sign-in         sign in, or create an account
 *   /select-company  choose a company (only for people in 2+ companies)
 *   /consent         allow or deny the AI app
 *
 * and one more, outside the connect flow:
 *
 *   /invitations     sign in and accept (or decline) an invitation to a company.
 *                    The plugin accepts only for a signed-in user whose
 *                    VERIFIED email matches the invitation (TENANCY.md, section 9).
 *
 * Better Auth's authorize endpoint redirects the browser here with the OAuth
 * request in the query string, signed (`sig`) so it can't be tampered with.
 * Each page sends that signed query back as `oauth_query`, and Better Auth
 * answers with the URL to go to next.
 *
 * The HTML is static. Anything that comes from the request (the app's ID, the
 * scopes, company names) is inserted with textContent in the browser, never as
 * HTML, so it can't inject markup. The scripts run only with a per-response
 * nonce allowed by the Content-Security-Policy.
 */

export const PAGE_PATHS = ["/sign-in", "/select-company", "/consent", "/invitations"] as const;
export type PagePath = (typeof PAGE_PATHS)[number];

export function isPagePath(pathname: string): pathname is PagePath {
  return (PAGE_PATHS as readonly string[]).includes(pathname);
}

/** Shared browser code: call a Better Auth endpoint with the signed OAuth query, then follow its redirect. */
const SHARED_SCRIPT = `
const oauthQuery = location.search.slice(1);
const errorBox = document.getElementById("error");
function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}
async function callAuth(path, body) {
  const response = await fetch("/api/auth" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
    credentials: "same-origin",
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error((data && (data.message || data.error_description || data.error)) || "Request failed (" + response.status + ")");
  return data;
}
function follow(data, fallbackMessage) {
  const next = data && (data.url || data.redirect_uri);
  if (typeof next === "string" && next) {
    location.href = next;
  } else {
    document.querySelector("main").replaceChildren(Object.assign(document.createElement("p"), { textContent: fallbackMessage }));
  }
}
`;

const SIGN_IN_BODY = `
<h1>Sign in to Stockroom</h1>
<p class="hint">An AI app wants to connect to your Stockroom sales data. Sign in first.</p>
<form id="form">
  <label id="name-row" hidden>Name <input id="name" name="name" autocomplete="name" maxlength="100"></label>
  <label>Email <input id="email" name="email" type="email" autocomplete="email" required maxlength="254"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="8" maxlength="128"></label>
  <button id="submit" type="submit">Sign in</button>
</form>
<p><button id="toggle" type="button" class="link">New here? Create an account</button></p>
`;

const SIGN_IN_SCRIPT = `
let creating = false;
document.getElementById("toggle").addEventListener("click", () => {
  creating = !creating;
  document.getElementById("name-row").hidden = !creating;
  document.getElementById("name").required = creating;
  document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "New here? Create an account";
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    const data = creating
      ? await callAuth("/sign-up/email", { name: document.getElementById("name").value, email, password })
      : await callAuth("/sign-in/email", { email, password });
    follow(data, "You're signed in. You can close this tab.");
  } catch (error) {
    showError(error.message);
  }
});
`;

const SELECT_COMPANY_BODY = `
<h1>Choose a company</h1>
<p class="hint">You belong to more than one company. Choose the one this AI app should work with. To switch later, disconnect and connect again.</p>
<ul id="companies" class="choices"></ul>
`;

const SELECT_COMPANY_SCRIPT = `
(async () => {
  try {
    const companies = await callAuth("/organization/list");
    const list = document.getElementById("companies");
    for (const company of companies) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = company.name;
      button.addEventListener("click", async () => {
        try {
          await callAuth("/organization/set-active", { organizationId: company.id });
          follow(await callAuth("/oauth2/continue", { postLogin: true }), "Company chosen. You can close this tab.");
        } catch (error) {
          showError(error.message);
        }
      });
      const item = document.createElement("li");
      item.append(button);
      list.append(item);
    }
  } catch (error) {
    showError(error.message);
  }
})();
`;

const CONSENT_BODY = `
<h1>Allow access?</h1>
<p><span id="client"></span> wants to read your Stockroom sales data as you.</p>
<p class="hint">It will be able to: <span id="scopes"></span></p>
<p class="hint">If you allow it, you will be sent back to <strong id="redirect"></strong>. Only allow it if you started connecting this app yourself.</p>
<p class="actions">
  <button id="allow" type="button">Allow</button>
  <button id="deny" type="button" class="secondary">Deny</button>
</p>
`;

const CONSENT_SCRIPT = `
const params = new URLSearchParams(location.search);
const clientId = params.get("client_id") || "";
// A CIMD client's ID is an HTTPS URL on our allow-list: its host name says who
// the app really is. Any other ID comes from Dynamic Client Registration, where
// anyone can register any name, so we never show that name: we say the app is
// unverified and show where the browser will be sent instead.
const client = document.getElementById("client");
client.textContent = "An unverified app (it registered itself, so we can't tell who made it)";
try {
  const id = new URL(clientId);
  if (id.protocol === "https:") {
    const name = Object.assign(document.createElement("strong"), { textContent: id.hostname });
    client.replaceChildren("The app ", name);
  }
} catch {}
let redirectHost = "an unknown address";
// A desktop app's custom scheme (com.example.app:/callback) has no host, so show the scheme.
try { const to = new URL(params.get("redirect_uri") || ""); redirectHost = to.host || to.protocol.slice(0, -1); } catch {}
document.getElementById("redirect").textContent = redirectHost;
const labels = { openid: "know who you are", profile: "see your name", email: "see your email address", offline_access: "stay connected without asking you to sign in again" };
document.getElementById("scopes").textContent = (params.get("scope") || "").split(" ").filter(Boolean).map((s) => labels[s] || s).join(", ") || "nothing extra";
async function answer(accept) {
  try {
    follow(await callAuth("/oauth2/consent", { accept }), accept ? "Access allowed. You can close this tab." : "Access denied. You can close this tab.");
  } catch (error) {
    showError(error.message);
  }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));
`;

const INVITATIONS_BODY = `
<h1>Company invitations</h1>
<section id="signed-out" hidden>
  <p class="hint">Sign in with the email address your invitation was sent to.</p>
  <form id="form">
    <label id="name-row" hidden>Name <input id="name" name="name" autocomplete="name" maxlength="100"></label>
    <label>Email <input id="email" name="email" type="email" autocomplete="email" required maxlength="254"></label>
    <label>Password <input id="password" name="password" type="password" autocomplete="current-password" required minlength="8" maxlength="128"></label>
    <button id="submit" type="submit">Sign in</button>
  </form>
  <p><button id="toggle" type="button" class="link">No account yet? Create one</button></p>
</section>
<section id="signed-in" hidden>
  <p class="hint">Signed in as <strong id="who"></strong>.</p>
  <p id="unverified" class="hint" hidden>Your email address hasn't been verified yet, so you can't accept invitations. Stockroom sends no email: ask the admin who invited you to have the Stockroom operator verify your address, then reload this page.</p>
  <ul id="invitations" class="choices"></ul>
  <p id="none" class="hint" hidden>You have no pending invitations.</p>
  <p id="done" hidden></p>
</section>
`;

const INVITATIONS_SCRIPT = `
const show = (id, on) => { document.getElementById(id).hidden = !on; };
let creating = false;
document.getElementById("toggle").addEventListener("click", () => {
  creating = !creating;
  show("name-row", creating);
  document.getElementById("name").required = creating;
  document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
  document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
  document.getElementById("toggle").textContent = creating ? "Have an account? Sign in" : "No account yet? Create one";
});
document.getElementById("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  errorBox.hidden = true;
  const email = document.getElementById("email").value;
  const password = document.getElementById("password").value;
  try {
    if (creating) await callAuth("/sign-up/email", { name: document.getElementById("name").value, email, password });
    else await callAuth("/sign-in/email", { email, password });
    await load();
  } catch (error) {
    showError(error.message);
  }
});
async function respond(invitation, accept) {
  errorBox.hidden = true;
  try {
    await callAuth(accept ? "/organization/accept-invitation" : "/organization/reject-invitation", { invitationId: invitation.id });
    document.getElementById("done").textContent = accept
      ? "You joined " + invitation.organizationName + ". To use it in Claude or ChatGPT, disconnect the Stockroom app there, connect again, and choose " + invitation.organizationName + "."
      : "Invitation declined.";
    show("done", true);
    await listInvitations();
  } catch (error) {
    showError(error.message);
  }
}
async function listInvitations() {
  const list = document.getElementById("invitations");
  list.replaceChildren();
  let invitations;
  try {
    invitations = await callAuth("/organization/list-user-invitations");
  } catch (error) {
    // The plugin refuses to list invitations for an unverified email.
    if (/verif/i.test(error.message)) show("unverified", true);
    else showError(error.message);
    return;
  }
  show("none", invitations.length === 0);
  for (const invitation of invitations) {
    const item = document.createElement("li");
    const label = document.createElement("p");
    label.textContent = invitation.organizationName + " invites you as " + (invitation.role || "member") + ".";
    const accept = Object.assign(document.createElement("button"), { type: "button", textContent: "Accept" });
    const decline = Object.assign(document.createElement("button"), { type: "button", textContent: "Decline", className: "secondary" });
    accept.addEventListener("click", () => respond(invitation, true));
    decline.addEventListener("click", () => respond(invitation, false));
    const actions = document.createElement("p");
    actions.className = "actions";
    actions.append(accept, decline);
    item.append(label, actions);
    list.append(item);
  }
}
async function load() {
  const session = await callAuth("/get-session").catch(() => null);
  show("signed-out", !session);
  show("signed-in", !!session);
  if (!session) return;
  document.getElementById("who").textContent = session.user.email;
  show("unverified", false);
  await listInvitations();
}
load();
`;

const PAGES: Record<PagePath, { title: string; body: string; script: string }> = {
  "/sign-in": { title: "Sign in", body: SIGN_IN_BODY, script: SIGN_IN_SCRIPT },
  "/select-company": { title: "Choose a company", body: SELECT_COMPANY_BODY, script: SELECT_COMPANY_SCRIPT },
  "/consent": { title: "Allow access", body: CONSENT_BODY, script: CONSENT_SCRIPT },
  "/invitations": { title: "Company invitations", body: INVITATIONS_BODY, script: INVITATIONS_SCRIPT },
};

const STYLE = `
[hidden] { display: none !important; }
body { font: 16px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; background: #f6f6f4; color: #1c1c1c; }
main { width: min(26rem, 92vw); background: #fff; padding: 2rem; border-radius: 12px; box-shadow: 0 1px 4px rgb(0 0 0 / 0.12); }
h1 { font-size: 1.4rem; margin-top: 0; }
label { display: block; margin-bottom: 0.9rem; font-weight: 600; }
input { display: block; width: 100%; box-sizing: border-box; margin-top: 0.3rem; padding: 0.55rem; font: inherit; border: 1px solid #bbb; border-radius: 6px; }
button { font: inherit; padding: 0.55rem 1.1rem; border-radius: 6px; border: 0; background: #1f5f4a; color: #fff; cursor: pointer; }
button.secondary { background: #e5e5e2; color: #1c1c1c; }
button.link { background: none; color: #1f5f4a; padding: 0; text-decoration: underline; }
.hint { color: #555; }
.choices { list-style: none; padding: 0; }
.choices button { width: 100%; margin-bottom: 0.5rem; text-align: left; }
.actions { display: flex; gap: 0.75rem; }
#error { color: #a11; }
@media (prefers-color-scheme: dark) {
  body { background: #161616; color: #eee; }
  main { background: #222; }
  .hint { color: #aaa; }
  input { background: #111; color: #eee; border-color: #555; }
  button.secondary { background: #3a3a3a; color: #eee; }
  button.link { color: #7fd1b3; }
  #error { color: #f88; }
}
`;

/** Renders one of the sign-in pages with a fresh script nonce and strict security headers. */
export function renderPage(path: PagePath): Response {
  const page = PAGES[path];
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${page.title} · Stockroom</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
${page.body}
<p id="error" role="alert" hidden></p>
</main>
<script nonce="${nonce}">${SHARED_SCRIPT}${page.script}</script>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      // Only our own nonce-tagged script and style run; the page may talk only
      // to this origin; and no other site may frame it (clickjacking).
      "Content-Security-Policy": [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'`,
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join("; "),
      "X-Frame-Options": "DENY",
      // The URL holds the signed OAuth request; don't leak it to other sites.
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
