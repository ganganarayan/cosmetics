// Server-side pageview logging to the central collector (analytics.divineleads.io),
// for the Cloudflare Worker build. Bots never run JavaScript, so full page loads
// are logged here, crawlers included; a.js in the page adds clicks and client
// navigations. Runs in ctx.waitUntil after the page is sent: the visitor never
// waits, and a failure never touches the response.
//
// Worker vars: ANALYTICS_URL (collector origin), ANALYTICS_SITE (site key).
// On the Node build (Railway) there is no waitUntil and no vars, so it is a no-op.

const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SKIP_PREFIXES = ["/_serverFn", "/_server", "/admin", "/api/", "/assets/", "/cdn-cgi/"];
const ASSET_RE = /\.(?!html?$)[a-z0-9]{1,8}$/i;
// Retry offsets in ms, so a collector restart is ridden out (stays under 30 s).
const RETRY_MS = [2000, 6000, 15000];

type Env = { ANALYTICS_URL?: string; ANALYTICS_SITE?: string };
type Ctx = { waitUntil?: (p: Promise<unknown>) => void };

function readCookie(header: string | null, name: string): string | null {
  const m = String(header ?? "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  if (!m || m[1] === undefined) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

function newId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

async function deliver(endpoint: string, body: string): Promise<void> {
  let waited = 0;
  for (let i = 0; i <= RETRY_MS.length; i++) {
    try {
      const r = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (r.status < 500 && r.status !== 429) return;
    } catch {
      // network error: retry
    }
    const next = RETRY_MS[i];
    if (next !== undefined) {
      await new Promise((res) => setTimeout(res, next - waited));
      waited = next;
    }
  }
}

/** Returns the response to send (with pt_vid / pt_sid cookies when logged). */
export function logPageview(
  request: Request,
  response: Response,
  env: unknown,
  ctx: unknown,
): Response {
  try {
    const e = (env ?? {}) as Env;
    const c = (ctx ?? {}) as Ctx;
    if (!e.ANALYTICS_URL || !e.ANALYTICS_SITE || typeof c.waitUntil !== "function") return response;
    if (request.method !== "GET") return response;
    const url = new URL(request.url);
    if (ASSET_RE.test(url.pathname) || SKIP_PREFIXES.some((p) => url.pathname.startsWith(p)))
      return response;
    const type = response.headers.get("content-type") ?? "";
    if (!/text\/html/i.test(type)) return response;

    const cookie = request.headers.get("cookie");
    let vid = readCookie(cookie, "pt_vid");
    const fromLink = url.searchParams.get("vid");
    if (!vid || !ID_RE.test(vid)) vid = fromLink && ID_RE.test(fromLink) ? fromLink : newId();
    let sid = readCookie(cookie, "pt_sid");
    const isNew = !sid || !ID_RE.test(sid);
    if (isNew) sid = newId();

    const cf = (request as Request & { cf?: { country?: string } }).cf;
    const event = {
      type: "pageview",
      source: "edge",
      site: e.ANALYTICS_SITE,
      host: url.hostname,
      path: url.pathname,
      query: url.search.replace(/^\?/, ""),
      ref: request.headers.get("referer") ?? "",
      ua: request.headers.get("user-agent") ?? "",
      ip: request.headers.get("cf-connecting-ip") ?? "",
      country: cf?.country ?? request.headers.get("cf-ipcountry") ?? "",
      status: response.status,
      vid,
      sid,
      isNew: isNew ? 1 : 0,
      eid: newId(),
    };
    const endpoint = `${e.ANALYTICS_URL.replace(/\/+$/, "")}/api/event`;
    c.waitUntil(deliver(endpoint, JSON.stringify(event)).catch(() => {}));

    const out = new Response(response.body, response);
    const secure = url.protocol === "https:" ? "; Secure" : "";
    out.headers.append(
      "set-cookie",
      `pt_vid=${vid}; Max-Age=31536000; Path=/; SameSite=Lax${secure}`,
    );
    out.headers.append("set-cookie", `pt_sid=${sid}; Max-Age=1800; Path=/; SameSite=Lax${secure}`);
    return out;
  } catch {
    return response;
  }
}
