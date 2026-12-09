// Server-only data layer: settings, content and counters, kept in the central
// collector's database (see storeConfig below). Swapping storage again means
// reimplementing only this module.
import "@tanstack/react-start/server-only";

import {
  analyticsSchema,
  contentSchema,
  DEFAULT_ANALYTICS,
  DEFAULT_CONTENT,
  DEFAULT_SETTINGS,
  settingsSchema,
  type Analytics,
  type Content,
  type Settings,
} from "./schema";
import { z } from "zod";

// The site has no disk of its own (it runs on Cloudflare). Settings, content and
// the counters live in the central collector's database on Railway, reached over
// HTTPS with a namespace token:
//   STORE_URL    collector origin, e.g. https://analytics.divineleads.io
//   STORE_TOKEN  the "cosmetics" token from the collector's STORE_TOKENS
// Reads fall back to the defaults when the store is unreachable, so the public
// site never breaks; admin saves report the failure instead.
const NS = "cosmetics";
const TIMEOUT_MS = 5000;

function storeConfig(): { url: string; token: string } | null {
  const url = (process.env["STORE_URL"] ?? "").replace(/\/+$/, "");
  const token = process.env["STORE_TOKEN"] ?? "";
  return url && token ? { url, token } : null;
}

async function call(path: string, init: RequestInit = {}): Promise<Response | null> {
  const cfg = storeConfig();
  if (!cfg) return null;
  try {
    return await fetch(`${cfg.url}/api/store/${NS}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
}

async function readDoc<T>(
  name: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  fallback: T,
): Promise<T> {
  const res = await call(`/docs/${name}`);
  if (!res || !res.ok) return fallback;
  try {
    const json = (await res.json()) as { body?: unknown };
    const parsed = schema.safeParse(json.body);
    return parsed.success ? parsed.data : fallback;
  } catch {
    return fallback;
  }
}

async function writeDoc<T>(
  name: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
  value: T,
): Promise<T> {
  const data = schema.parse(value);
  const res = await call(`/docs/${name}`, { method: "PUT", body: JSON.stringify(data) });
  if (!res || !res.ok) throw new Error("Could not save. The data store did not answer, try again.");
  return data;
}

async function bump(bucket: keyof Omit<Analytics, "updatedAt">, key: string): Promise<void> {
  await call("/counters", {
    method: "POST",
    body: JSON.stringify({ bucket, key: key.slice(0, 300) }),
  });
}

const FILES = {
  settings: "settings",
  content: "content",
} as const;

// --- Settings -------------------------------------------------------------
// On first read (no file yet) seed from env so a fresh deploy keeps whatever
// VITE_* values were already configured, then becomes admin-editable.
function seededSettings(): Settings {
  return settingsSchema.parse({
    assessmentUrl: process.env["VITE_ASSESSMENT_URL"] ?? DEFAULT_SETTINGS.assessmentUrl,
    metaPixelId: process.env["VITE_META_PIXEL_ID"] ?? DEFAULT_SETTINGS.metaPixelId,
    ga4Id: process.env["VITE_GA4_MEASUREMENT_ID"] ?? DEFAULT_SETTINGS.ga4Id,
    contactEmail: DEFAULT_SETTINGS.contactEmail,
    whatsappNumber: DEFAULT_SETTINGS.whatsappNumber,
  });
}

export function getSettings(): Promise<Settings> {
  return readDoc(FILES.settings, settingsSchema, seededSettings());
}
export function saveSettings(value: Settings): Promise<Settings> {
  return writeDoc(FILES.settings, settingsSchema, value);
}

// --- Content --------------------------------------------------------------
export function getContent(): Promise<Content> {
  return readDoc(FILES.content, contentSchema, DEFAULT_CONTENT);
}
export function saveContent(value: Content): Promise<Content> {
  return writeDoc(FILES.content, contentSchema, value);
}

// --- Analytics (lightweight aggregate counters) ---------------------------
export async function getAnalytics(): Promise<Analytics> {
  const res = await call("/counters");
  if (!res || !res.ok) return DEFAULT_ANALYTICS;
  try {
    const json = (await res.json()) as { counters?: Record<string, unknown>; updated_ts?: number };
    const c = json.counters ?? {};
    const parsed = analyticsSchema.safeParse({
      pageViews: c["pageViews"] ?? {},
      ctaClicks: c["ctaClicks"] ?? {},
      botHits: c["botHits"] ?? {},
      updatedAt: json.updated_ts ? new Date(json.updated_ts).toISOString() : "",
    });
    return parsed.success ? parsed.data : DEFAULT_ANALYTICS;
  } catch {
    return DEFAULT_ANALYTICS;
  }
}
export function incrementPageView(path: string): Promise<void> {
  return bump("pageViews", path);
}
export function incrementCta(location: string): Promise<void> {
  return bump("ctaClicks", location);
}
export function incrementBotHit(bot: string): Promise<void> {
  return bump("botHits", bot);
}
