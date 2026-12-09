/**
 * The three small pages a person sees while connecting this server from
 * Claude or ChatGPT: sign in (or create an account), pick a company if
 * needed, and approve access. Plain HTML and a few lines of JavaScript that
 * call Better Auth's endpoints; no framework, so every line is readable.
 *
 * Each page forwards the signed OAuth query (`oauth_query`) it was opened
 * with, so Better Auth can continue the same sign-in flow afterwards.
 */

const STYLE = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 26rem; margin: 3rem auto; padding: 0 1rem; line-height: 1.5; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: .8rem; }
  input, button { font: inherit; width: 100%; padding: .5rem; margin-top: .25rem; box-sizing: border-box; }
  button { margin-top: 1rem; cursor: pointer; }
  .muted { opacity: .7; font-size: .9rem; }
  .error { color: #c62828; }
`;

// Shared helper for every page: POST JSON to Better Auth, then follow the
// redirect it asks for, or show its error message.
const SCRIPT_HELPERS = `
  const oauthQuery = location.search.slice(1);
  const show = (msg) => { document.getElementById("msg").textContent = msg; };
  async function post(path, body) {
    const res = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "include",
      body: JSON.stringify(oauthQuery ? { ...body, oauth_query: oauthQuery } : body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || data.error_description || ("Error " + res.status));
    return data;
  }
  function follow(data, fallback) {
    const url = data.url || data.redirect_uri || (data.redirect && data.url);
    if (url) location.href = url; else show(fallback);
  }
`;

function page(title: string, body: string, script: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Stockroom Inventory</title><style>${STYLE}</style></head>
<body>${body}<p id="msg" class="error" role="alert"></p>
<script type="module">${SCRIPT_HELPERS}${script}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own scripts and our own API; no framing (clickjacking).
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    },
  });
}

export function signInPage(): Response {
  return page(
    "Sign in",
    `<h1>Sign in to Stockroom Inventory</h1>
<p class="muted">New here? Fill in your name too and choose <b>Create account</b>. A personal company is created for you.</p>
<form id="f">
  <label>Name (new accounts only)<input name="name" autocomplete="name"></label>
  <label>Email<input name="email" type="email" required autocomplete="email"></label>
  <label>Password (10+ characters)<input name="password" type="password" required minlength="10" autocomplete="current-password"></label>
  <button name="action" value="signin">Sign in</button>
  <button name="action" value="signup">Create account</button>
</form>`,
    `document.getElementById("f").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = new FormData(e.target);
  const action = e.submitter?.value;
  try {
    const body = { email: form.get("email"), password: form.get("password") };
    const data = action === "signup"
      ? await post("/sign-up/email", { ...body, name: form.get("name") || form.get("email") })
      : await post("/sign-in/email", body);
    follow(data, "You are signed in. You can close this tab and go back to Claude or ChatGPT.");
  } catch (err) { show(err.message); }
});`,
  );
}

export function selectCompanyPage(): Response {
  return page(
    "Choose a company",
    `<h1>Which company is this connection for?</h1>
<p class="muted">The AI app will only see data of the company you pick.</p>
<div id="list">Loading…</div>`,
    `const res = await fetch("/api/auth/organization/list", { credentials: "include" });
const orgs = res.ok ? await res.json() : [];
const list = document.getElementById("list");
list.textContent = orgs.length ? "" : "You are not in any company yet.";
for (const org of orgs) {
  const b = document.createElement("button");
  b.textContent = org.name;
  b.addEventListener("click", async () => {
    try {
      await post("/organization/set-active", { organizationId: org.id });
      follow(await post("/oauth2/continue", { postLogin: true }), "Company selected.");
    } catch (err) { show(err.message); }
  });
  list.appendChild(b);
}`,
  );
}

export function consentPage(): Response {
  return page(
    "Allow access",
    `<h1>Allow access?</h1>
<p><b id="client"></b> wants to use your Stockroom Inventory data in your current company.</p>
<p class="muted">Requested access: <span id="scope"></span></p>
<button id="allow">Allow</button>
<button id="deny">Deny</button>`,
    `const q = new URLSearchParams(location.search);
document.getElementById("scope").textContent = q.get("scope") || "basic profile";
document.getElementById("client").textContent = "An AI app";
fetch("/api/auth/oauth2/public-client?client_id=" + encodeURIComponent(q.get("client_id") || ""), { credentials: "include" })
  .then((r) => r.ok ? r.json() : null)
  .then((c) => { if (c && c.client_name) document.getElementById("client").textContent = c.client_name; })
  .catch(() => {});
async function answer(accept) {
  try { follow(await post("/oauth2/consent", { accept }), accept ? "Access allowed." : "Access denied."); }
  catch (err) { show(err.message); }
}
document.getElementById("allow").addEventListener("click", () => answer(true));
document.getElementById("deny").addEventListener("click", () => answer(false));`,
  );
}

/**
 * Step 7: where an invited person accepts. invite_member returns a link to
 * this page. The person must be signed in, in this browser, with the SAME
 * email the invitation was made for; Better Auth checks that, and that the
 * invitation is still pending and not expired. The server sends no email,
 * so see TENANCY.md for what this does and doesn't prove.
 */
export function acceptInvitationPage(): Response {
  return page(
    "Join a company",
    `<h1>Join a company on Stockroom Inventory</h1>
<p>1. Sign in first, with the email address the invitation was sent to:
   <a href="/sign-in" target="_blank" rel="noopener">open the sign-in page</a> (new tab), then come back here.</p>
<p>2. Then accept:</p>
<button id="accept">Accept the invitation</button>
<p class="muted">After joining, reconnect the Stockroom connector in Claude or ChatGPT and pick the new company.</p>`,
    // This page sends its own request: the shared post() helper would attach
    // this page's ?id=... as an OAuth query, which doesn't belong here.
    `const id = new URLSearchParams(location.search).get("id") || "";
document.getElementById("accept").addEventListener("click", async () => {
  const res = await fetch("/api/auth/organization/accept-invitation", {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ invitationId: id }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    document.getElementById("msg").className = "";
    show("Done: you are now a member. Reconnect the Stockroom connector and pick this company.");
  } else if (res.status === 401) {
    show("Please sign in first (step 1), then press Accept again.");
  } else {
    show(data.message || ("Could not accept (error " + res.status + ")."));
  }
});`,
  );
}
