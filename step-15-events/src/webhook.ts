/**
 * Step 15: webhook delivery for the Events extension, and the checks that
 * keep it safe. A webhook URL comes from the CLIENT, so the server must not
 * trust it: a URL that points inside a network (localhost, 10.x, the cloud
 * metadata address 169.254.169.254...) would turn our server into a tool for
 * reaching places the attacker can't reach (server-side request forgery).
 *
 * The rules, checked at subscribe time AND again before every delivery:
 *   - https only, default port, no user name or password in the URL
 *   - the host is not an IP address in a private, local, link-local,
 *     carrier-grade NAT, documentation or multicast range
 *   - the host is not localhost, *.local, *.internal, *.lan, *.home.arpa or a
 *     single-label name
 *   - the host's DNS answers (A and AAAA, through DNS over HTTPS) are not in
 *     those ranges either. If DNS can't be read, the URL is refused.
 *   - redirects are never followed (redirect: "manual"; a 3xx is a failure)
 * Cloudflare Workers also block private addresses themselves; we check
 * anyway, because the platform rule is not part of OUR code or tests.
 *
 * Signing follows Standard Webhooks, as the Events spec asks:
 *   webhook-signature: v1,<base64 HMAC-SHA256(secret, "<id>.<timestamp>.<body>")>
 */

const PRIVATE_V4: Array<[number, number]> = [
  // [network as a 32-bit number, prefix length]
  [0x00000000, 8], // 0.0.0.0/8 "this network"
  [0x0a000000, 8], // 10.0.0.0/8 private
  [0x64400000, 10], // 100.64.0.0/10 carrier-grade NAT
  [0x7f000000, 8], // 127.0.0.0/8 loopback
  [0xa9fe0000, 16], // 169.254.0.0/16 link-local (cloud metadata lives here)
  [0xac100000, 12], // 172.16.0.0/12 private
  [0xc0000000, 24], // 192.0.0.0/24 protocol assignments
  [0xc0000200, 24], // 192.0.2.0/24 documentation
  [0xc0a80000, 16], // 192.168.0.0/16 private
  [0xc6120000, 15], // 198.18.0.0/15 benchmarking
  [0xc6336400, 24], // 198.51.100.0/24 documentation
  [0xcb007100, 24], // 203.0.113.0/24 documentation
  [0xe0000000, 4], // 224.0.0.0/4 multicast
  [0xf0000000, 4], // 240.0.0.0/4 reserved, and 255.255.255.255
];

function v4ToNumber(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}

/** True for an IPv4 or IPv6 address we must never call. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = v4ToNumber(ip);
  if (v4 !== null) {
    return PRIVATE_V4.some(([net, bits]) => {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return ((v4 & mask) >>> 0) === net;
    });
  }
  const v6 = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!v6.includes(":")) return true; // not an address we understand: refuse
  // IPv4-mapped (::ffff:10.0.0.1) and NAT64 (64:ff9b::10.0.0.1): check the IPv4 part.
  const tail = v6.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (tail) return isPrivateAddress(tail[1]) || !/^(::ffff:|64:ff9b::)/.test(v6);
  if (/^::ffff:/.test(v6) || /^64:ff9b::/.test(v6)) return true; // mapped, written in hex: refuse rather than decode
  if (v6 === "::" || v6 === "::1") return true; // unspecified, loopback
  const first = parseInt(v6.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (/^2001:0?db8:/.test(v6)) return true; // documentation
  return false;
}

const BLOCKED_NAMES = /(^|\.)(localhost|local|internal|lan|intranet|home\.arpa|localdomain)$/i;

export class WebhookUrlError extends Error {}

/** Looks up a host's A and AAAA addresses. Replaceable in tests. */
export type Resolver = (host: string) => Promise<string[]>;

/** DNS over HTTPS (Cloudflare's public resolver, JSON API). */
export const dohResolve: Resolver = async (host) => {
  const out: string[] = [];
  for (const type of ["A", "AAAA"]) {
    const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`DNS lookup failed (${res.status})`);
    const body = (await res.json()) as { Answer?: Array<{ type: number; data: string }> };
    // 1 = A, 28 = AAAA. CNAME records (5) are followed by the resolver and their targets appear too.
    for (const a of body.Answer ?? []) if (a.type === 1 || a.type === 28) out.push(a.data);
  }
  return out;
};

/**
 * Checks a webhook URL. Returns the normalised URL, or throws
 * WebhookUrlError with a message the client can act on.
 */
export async function checkWebhookUrl(raw: string, resolve: Resolver = dohResolve): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlError("The webhook URL is not a valid URL.");
  }
  if (url.protocol !== "https:") throw new WebhookUrlError("The webhook URL must use https.");
  if (url.username || url.password) throw new WebhookUrlError("The webhook URL must not contain a user name or password.");
  if (url.port !== "") throw new WebhookUrlError("The webhook URL must use the default https port.");
  // The URL parser already turned forms like https://2130706433/ into 127.0.0.1.
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isIp = v4ToNumber(host) !== null || host.includes(":");
  if (isIp) {
    if (isPrivateAddress(host)) throw new WebhookUrlError("The webhook URL points at a private or local address.");
  } else {
    if (!host.includes(".") || BLOCKED_NAMES.test(host)) throw new WebhookUrlError("The webhook URL's host is a local or internal name.");
    let addresses: string[];
    try {
      addresses = await resolve(host);
    } catch {
      throw new WebhookUrlError("The webhook URL's host name could not be looked up. Try again later.");
    }
    if (addresses.length === 0) throw new WebhookUrlError("The webhook URL's host name has no address.");
    if (addresses.some(isPrivateAddress)) throw new WebhookUrlError("The webhook URL's host name points at a private or local address.");
  }
  url.hash = "";
  return url.toString();
}

/** "whsec_" + base64 of 24 to 64 random bytes, as the Events spec requires. */
export function webhookSecretBytes(secret: string): Uint8Array | null {
  const m = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret);
  if (!m) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

function base64(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

/** The Standard Webhooks signature for one body. */
export async function signWebhook(secret: string, webhookId: string, timestamp: number, body: string): Promise<string> {
  const key = webhookSecretBytes(secret);
  if (!key) throw new Error("bad webhook secret"); // checked at subscribe time; never reached
  const hmac = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`${webhookId}.${timestamp}.${body}`));
  return `v1,${base64(sig)}`;
}

export type DeliveryResult = "ok" | "gone" | "failed";

/**
 * POSTs one signed body. Never follows a redirect, gives up after 5 seconds,
 * and reads only the status (and, for verification, a small body).
 */
export async function postWebhook(
  url: string,
  secret: string,
  subscriptionId: string,
  webhookId: string,
  body: string,
): Promise<{ result: DeliveryResult; text: string }> {
  const timestamp = Math.floor(Date.now() / 1000);
  try {
    const res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        "content-type": "application/json",
        "webhook-id": webhookId,
        "webhook-timestamp": String(timestamp),
        "webhook-signature": await signWebhook(secret, webhookId, timestamp, body),
        "X-MCP-Subscription-Id": subscriptionId,
      },
      body,
    });
    const text = res.status >= 200 && res.status < 300 ? (await res.text()).slice(0, 1000) : "";
    if (res.status >= 200 && res.status < 300) return { result: "ok", text };
    // 410 Gone: the receiver says "stop sending". Not retried (the spec says so).
    if (res.status === 410) return { result: "gone", text: "" };
    return { result: "failed", text: "" }; // 3xx included: we never follow redirects
  } catch {
    return { result: "failed", text: "" };
  }
}

/**
 * The verification handshake, before ANY event is sent: we POST a random
 * challenge and the receiver must echo it back. It proves the URL's owner
 * asked for these events (and holds the secret), so nobody can point our
 * webhooks at someone else's endpoint.
 */
export async function verifyEndpoint(url: string, secret: string, subscriptionId: string): Promise<boolean> {
  const challenge = crypto.randomUUID();
  const body = JSON.stringify({ type: "verification", challenge });
  const { result, text } = await postWebhook(url, secret, subscriptionId, `verify_${crypto.randomUUID()}`, body);
  if (result !== "ok") return false;
  if (text.trim() === challenge) return true;
  try {
    return (JSON.parse(text) as { challenge?: unknown }).challenge === challenge;
  } catch {
    return false;
  }
}
