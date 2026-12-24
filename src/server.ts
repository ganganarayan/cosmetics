import "./lib/error-capture";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";
import { logPageview } from "./lib/edge-log";

// Content-Security-Policy allowing the app's own inline hydration scripts/styles,
// Google Fonts, and GA4 + Meta Pixel. 'unsafe-inline' is required for TanStack
// Start's inline SSR scripts and the analytics bootstraps.
const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "img-src 'self' data: https:",
  "font-src 'self' https://fonts.gstatic.com data:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "script-src 'self' 'unsafe-inline' https://www.googletagmanager.com https://connect.facebook.net https://www.google-analytics.com https://analytics.divineleads.io https://powertools.staging.divineleads.io https://app.content360.divineleads.io",
  "connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com https://connect.facebook.net https://analytics.divineleads.io https://powertools.staging.divineleads.io https://app.content360.divineleads.io",
  "form-action 'self'",
].join("; ");

const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "SAMEORIGIN",
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), browsing-topics=()",
};

function withSecurityHeaders(response: Response): Response {
  try {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) response.headers.set(k, v);
  } catch {
    // Headers immutable (rare) — return as-is rather than fail the request.
  }
  return response;
}

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m.default ?? m) as ServerEntry,
    );
  }
  return serverEntryPromise;
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isH3SwallowedErrorBody(body)) return response;

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isH3SwallowedErrorBody(body: string): boolean {
  try {
    const payload = JSON.parse(body) as { unhandled?: unknown; message?: unknown };
    return payload.unhandled === true && payload.message === "HTTPError";
  } catch {
    return false;
  }
}

// On Cloudflare, Nitro does not pass the Worker env and context to this entry;
// it attaches them to the request (request.runtime.cloudflare, request.waitUntil)
// and to globalThis.__env__. On Railway none of these exist.
type WaitUntil = (p: Promise<unknown>) => void;
type CfRequest = Request & {
  waitUntil?: WaitUntil;
  runtime?: { cloudflare?: { env?: unknown; context?: { waitUntil?: WaitUntil } } };
};
function workerBindings(request: Request): { env: unknown; ctx: { waitUntil?: WaitUntil } } {
  const r = request as CfRequest;
  const cf = r.runtime?.cloudflare;
  const env = cf?.env ?? (globalThis as { __env__?: unknown }).__env__ ?? {};
  const context = cf?.context;
  const waitUntil =
    r.waitUntil ?? (context?.waitUntil ? context.waitUntil.bind(context) : undefined);
  return { env, ctx: waitUntil ? { waitUntil } : {} };
}

// Deploy verification: the Worker gets GIT_SHA from the deploy workflow, Railway
// sets RAILWAY_GIT_COMMIT_SHA.
function versionResponse(env: unknown): Response {
  const e = (env ?? {}) as { GIT_SHA?: string };
  const sha = e.GIT_SHA ?? process.env["GIT_SHA"] ?? process.env["RAILWAY_GIT_COMMIT_SHA"] ?? null;
  return new Response(JSON.stringify({ sha }), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    const cf = workerBindings(request);
    if (new URL(request.url).pathname === "/api/version") return versionResponse(cf.env);
    try {
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      const page = await normalizeCatastrophicSsrResponse(response);
      return withSecurityHeaders(logPageview(request, page, cf.env, cf.ctx));
    } catch (error) {
      console.error(error);
      return withSecurityHeaders(
        new Response(renderErrorPage(), {
          status: 500,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      );
    }
  },
};
