/**
 * Catalog access and resource URL construction.
 *
 * All traffic goes to the pinned origin over HTTPS. Redirects are never
 * followed (a redirect on a payment path is a classic credential/quote
 * swap), requests are time- and size-bounded, and resource URLs can only
 * be built from the pinned templates with whitelisted parameters — the
 * caller (and especially an LLM) can never inject an arbitrary URL, path,
 * recipient or amount.
 */
import { BIQ_ORIGIN, CATALOG_URL, CHAIN_SLUGS, RESOURCES } from "./trust.js";

export type FetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export const defaultFetch: FetchFn = async (url, init) => {
  const res = await fetch(url, init);
  return {
    status: res.status,
    headers: res.headers,
    text: () => res.text(),
  };
};

export interface HttpResult {
  status: number;
  headers: { get(name: string): string | null };
  text: string;
}

export class HttpError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Bounded GET. Throws HttpError('timeout'|'too_large'|'network') on transport failure. */
export async function httpGet(
  fetchFn: FetchFn,
  url: string,
  opts: { timeoutMs?: number; maxBytes?: number; headers?: Record<string, string> } = {},
): Promise<HttpResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 1_000_000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { accept: "application/json", ...(opts.headers ?? {}) },
      redirect: "manual",
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new HttpError(
      ctrl.signal.aborted ? "timeout" : "network",
      `GET ${url} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  if (text.length > maxBytes) {
    throw new HttpError("too_large", `response from ${url} exceeds ${maxBytes} bytes`);
  }
  return { status: res.status, headers: res.headers, text };
}

export interface CatalogItem {
  id: string;
  path: string;
  price: string;
  title: string;
  /** Free sample output published in the catalog, if any (clearly a sample). */
  sampleOutput: unknown | null;
}

export async function fetchCatalog(fetchFn: FetchFn = defaultFetch): Promise<Map<string, CatalogItem>> {
  const res = await httpGet(fetchFn, CATALOG_URL, { maxBytes: 4_000_000 });
  if (res.status !== 200) {
    throw new HttpError("catalog_status", `catalog returned HTTP ${res.status}`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new HttpError("catalog_parse", "catalog is not valid JSON");
  }
  const items = new Map<string, CatalogItem>();
  const list: any[] = Array.isArray(parsed?.data) ? parsed.data : [];
  for (const it of list) {
    if (typeof it?.id !== "string") continue;
    items.set(it.id, {
      id: it.id,
      path: String(it.path ?? ""),
      price: String(it.price ?? ""),
      title: String(it.title ?? ""),
      sampleOutput: it?.discovery?.output?.example ?? null,
    });
  }
  return items;
}

export interface ResourceParams {
  days?: number;
  minImportance?: number;
  chain?: string;
}

/**
 * Build the URL for a resource from its pinned template. Parameters are
 * whitelisted per resource and range-checked; anything else throws.
 */
export function buildResourceUrl(resourceId: string, params: ResourceParams = {}): string {
  const def = RESOURCES[resourceId];
  if (!def) throw new Error(`unknown resource: ${resourceId}`);
  let path = def.pathTemplate;
  const query = new URLSearchParams();
  if (resourceId === "brief") {
    if (Object.keys(params).length > 0) throw new Error("brief takes no parameters");
  } else if (resourceId === "event-risk") {
    for (const k of Object.keys(params)) {
      if (k !== "days" && k !== "minImportance") throw new Error(`event-risk: unexpected param ${k}`);
    }
    if (params.days !== undefined) {
      if (!Number.isInteger(params.days) || params.days < 1 || params.days > 90) {
        throw new Error("event-risk: days must be an integer 1..90");
      }
      query.set("days", String(params.days));
    }
    if (params.minImportance !== undefined) {
      if (![1, 2, 3].includes(params.minImportance)) {
        throw new Error("event-risk: minImportance must be 1, 2 or 3");
      }
      query.set("minImportance", String(params.minImportance));
    }
  } else if (resourceId === "chain-activity") {
    for (const k of Object.keys(params)) {
      if (k !== "chain") throw new Error(`chain-activity: unexpected param ${k}`);
    }
    if (!params.chain || !(CHAIN_SLUGS as readonly string[]).includes(params.chain)) {
      throw new Error(`chain-activity: chain must be one of the catalog slugs`);
    }
    path = path.replace("{chain}", params.chain);
  }
  const qs = query.toString();
  return `${BIQ_ORIGIN}${path}${qs ? `?${qs}` : ""}`;
}

/** Canonical request fingerprint used for idempotency (method + URL + resource). */
export async function requestFingerprint(resourceId: string, url: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(`GET\n${url}\n${resourceId}`).digest("hex");
}

export interface DataValidation {
  ok: boolean;
  /** The data's own timestamp (asOf / refreshedAt / from), when present. */
  sourceTimestamp: string | null;
  reason?: string;
}

/** Structural validation of a paid response body, per resource. */
export function validateResourceData(resourceId: string, bodyText: string): DataValidation {
  let parsed: any;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, sourceTimestamp: null, reason: "response is not valid JSON" };
  }
  const data = parsed?.data;
  if (!data || typeof data !== "object") {
    return { ok: false, sourceTimestamp: null, reason: "response has no data object" };
  }
  if (resourceId === "brief") {
    if (!Array.isArray(data.coins) || typeof data.asOf !== "string") {
      return { ok: false, sourceTimestamp: null, reason: "brief data missing coins/asOf" };
    }
    return { ok: true, sourceTimestamp: data.asOf };
  }
  if (resourceId === "event-risk") {
    if (!Array.isArray(data.events)) {
      return { ok: false, sourceTimestamp: null, reason: "event-risk data missing events" };
    }
    return { ok: true, sourceTimestamp: typeof data.from === "string" ? data.from : null };
  }
  if (resourceId === "chain-activity") {
    if (!Array.isArray(data.metrics)) {
      return { ok: false, sourceTimestamp: null, reason: "chain-activity data missing metrics" };
    }
    return { ok: true, sourceTimestamp: typeof data.refreshedAt === "string" ? data.refreshedAt : null };
  }
  return { ok: false, sourceTimestamp: null, reason: `no validator for resource ${resourceId}` };
}
