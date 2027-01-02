import { createHash, hkdfSync } from "node:crypto";

export const DEFAULT_MAX_RATE_LIMIT_BUCKETS = 10_000;
export const DEFAULT_AUTH_CACHE_MAX_ENTRIES = 10_000;
export const DEFAULT_AUTH_CACHE_TTL_MS = 20_000;
export const MIN_AUTH_CACHE_TTL_MS = 15_000;
export const MAX_AUTH_CACHE_TTL_MS = 30_000;
export const DEFAULT_AUTH_NEGATIVE_CACHE_TTL_MS = 3_000;
export const MAX_AUTH_NEGATIVE_CACHE_TTL_MS = 3_000;
export const DEFAULT_CATALOG_CACHE_TTL_MS = 60_000;
export const MAX_CATALOG_CACHE_TTL_MS = 300_000;
export const DEFAULT_CATALOG_CACHE_MAX_ENTRIES = 256;
export const DEFAULT_CATALOG_CACHE_MAX_BYTES = 16 * 1_024 * 1_024;
export const DEFAULT_CONSUMED_CONFIRMATION_TTL_MS = 10 * 60_000;
export const DEFAULT_CONSUMED_CONFIRMATION_MAX_ENTRIES = 10_000;

export interface BoundedSingleflightCacheOptions {
  maxEntries: number;
  maxBytes?: number;
  clock?: () => number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  bytes: number;
}

/**
 * Strictly bounded O(1) LRU + TTL cache with in-flight singleflight coalescing.
 * Uses JavaScript Map insertion order for O(1) recency refresh and eviction.
 */
export class BoundedSingleflightCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number | undefined;
  private readonly clock: () => number;
  private totalBytes = 0;

  constructor(options: BoundedSingleflightCacheOptions) {
    this.maxEntries = Math.max(0, Math.floor(options.maxEntries));
    this.maxBytes =
      options.maxBytes !== undefined ? Math.max(0, Math.floor(options.maxBytes)) : undefined;
    this.clock = options.clock ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get(key: string): { hit: true; value: T } | { hit: false } {
    if (this.maxEntries <= 0) return { hit: false };
    const now = this.clock();
    const entry = this.entries.get(key);
    if (entry === undefined) return { hit: false };
    this.entries.delete(key);
    if (entry.expiresAt <= now) {
      this.totalBytes -= entry.bytes;
      return { hit: false };
    }
    this.entries.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: string, value: T, ttlMs: number, estimatedBytes = 0): void {
    if (this.maxEntries <= 0 || ttlMs <= 0) return;
    const bytes = Math.max(0, Math.floor(estimatedBytes));
    if (this.maxBytes !== undefined && bytes > this.maxBytes) return;

    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.entries.delete(key);
      this.totalBytes -= existing.bytes;
    }

    while (
      this.entries.size >= this.maxEntries ||
      (this.maxBytes !== undefined && this.totalBytes + bytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest !== undefined) this.totalBytes -= oldest.bytes;
    }

    this.entries.set(key, {
      value,
      expiresAt: this.clock() + ttlMs,
      bytes,
    });
    this.totalBytes += bytes;
  }

  async getOrLoad(
    key: string,
    loader: () => Promise<T>,
    resolveTtlMs: (value: T, now: number) => number,
    estimateBytes?: (value: T) => number,
  ): Promise<T> {
    const cached = this.get(key);
    if (cached.hit) return cached.value;

    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    let pending: Promise<T> | undefined;
    pending = (async () => {
      try {
        const value = await loader();
        const now = this.clock();
        const ttlMs = resolveTtlMs(value, now);
        if (ttlMs > 0) {
          const bytes = estimateBytes ? estimateBytes(value) : 0;
          this.set(key, value, ttlMs, bytes);
        }
        return value;
      } finally {
        if (this.inFlight.get(key) === pending) {
          this.inFlight.delete(key);
        }
      }
    })();
    this.inFlight.set(key, pending);
    return pending;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

/**
 * Strictly bounded O(1) fixed-window rate limiter with LRU eviction.
 * Never performs O(N) table sweeps and never grows beyond `maxEntries`.
 */
export class FixedWindowLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();
  private readonly maxEntries: number;

  constructor(
    private readonly defaultLimit: number,
    private readonly windowMs: number,
    maxEntries = DEFAULT_MAX_RATE_LIMIT_BUCKETS,
  ) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.buckets.size;
  }

  allow(
    key: string,
    overrideLimit?: number,
    now = Date.now(),
  ): { allowed: boolean; retryAfterSeconds: number } {
    const limit =
      overrideLimit !== undefined && overrideLimit > 0 ? overrideLimit : this.defaultLimit;
    if (limit <= 0) return { allowed: true, retryAfterSeconds: 0 };

    const current = this.buckets.get(key);
    if (current !== undefined) {
      // Refresh LRU recency in O(1).
      this.buckets.delete(key);
      if (current.resetAt <= now) {
        this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      this.buckets.set(key, current);
      if (current.count >= limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1_000)),
        };
      }
      current.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    }

    // Evict least-recently-used entry in O(1) when at capacity (no O(N) sweep).
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }

    this.buckets.set(key, { count: 1, resetAt: now + this.windowMs });
    return { allowed: true, retryAfterSeconds: 0 };
  }
}

/**
 * Always cancel/release unread Fetch/Undici response bodies so sockets return to the pool
 * immediately instead of stalling or exhausting connections at high concurrency.
 */
export async function cancelResponseBody(response: Response | undefined): Promise<void> {
  if (!response?.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Ignore errors from already-consumed, locked, or errored streams.
  }
}

/** Strict tenant + IP-isolated auth cache key derived via HKDF-SHA256. */
export function authCacheKey(
  mode: "oauth" | "api_key",
  token: string,
  clientIp: string,
): string {
  return Buffer.from(
    hkdfSync("sha256", token, `${mode}:${clientIp}`, "sparkray.mcp.auth-cache", 32),
  ).toString("hex");
}

/** Strict baseUrl + principal-isolated catalog cache key. */
export function catalogCacheKey(
  baseUrl: string,
  principalHash: string,
  operation: "models_list" | "model_get",
  normalizedArgs: string,
): string {
  const scopeHash = createHash("sha256").update(`${baseUrl}:${principalHash}`).digest("hex");
  const argsHash = createHash("sha256").update(normalizedArgs).digest("hex");
  return `${scopeHash}:${operation}:${argsHash}`;
}

export function hashPrincipal(principalBinding: string): string {
  return createHash("sha256").update(principalBinding).digest("hex");
}

/** One spending confirmation that the backend has already accepted as used. */
export interface ConsumedConfirmation {
  confirmationId: string;
  requestFingerprint: string;
  idempotencyKey: string;
}

/**
 * Remembers which web spending confirmations this process has just consumed, so that a create whose
 * response was lost can be repeated without a second approval. A confirmation is single-use on the
 * backend: without this record the repeat is refused before it can reach the idempotent create.
 *
 * A record matches only when the caller, the confirmation, the request and the idempotency key are
 * all the same, so the most a match can ever do is send the same create under the same key again -
 * which the backend answers with the original task. Entries are bounded in number and expire a fixed
 * time after the confirmation was consumed; a match does not extend them.
 */
export class ConsumedConfirmationRegistry {
  private readonly entries: BoundedSingleflightCache<ConsumedConfirmation>;
  private readonly ttlMs: number;

  constructor(options: { maxEntries?: number; ttlMs?: number; clock?: () => number } = {}) {
    this.entries = new BoundedSingleflightCache<ConsumedConfirmation>({
      maxEntries: options.maxEntries ?? DEFAULT_CONSUMED_CONFIRMATION_MAX_ENTRIES,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
    });
    this.ttlMs = options.ttlMs ?? DEFAULT_CONSUMED_CONFIRMATION_TTL_MS;
  }

  get size(): number {
    return this.entries.size;
  }

  remember(principalHash: string, confirmation: ConsumedConfirmation): void {
    this.entries.set(this.key(principalHash, confirmation), { ...confirmation }, this.ttlMs);
  }

  matches(principalHash: string, confirmation: ConsumedConfirmation): boolean {
    const found = this.entries.get(this.key(principalHash, confirmation));
    return (
      found.hit &&
      found.value.requestFingerprint === confirmation.requestFingerprint &&
      found.value.idempotencyKey === confirmation.idempotencyKey
    );
  }

  private key(principalHash: string, confirmation: ConsumedConfirmation): string {
    return JSON.stringify([principalHash, confirmation.confirmationId]);
  }
}

/** Clamp positive auth cache TTL to the safe 15s-30s range (default 20s). */
export function parseAuthCacheTtlMs(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_AUTH_CACHE_TTL_MS;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_AUTH_CACHE_TTL_MS;
  return Math.min(MAX_AUTH_CACHE_TTL_MS, Math.max(MIN_AUTH_CACHE_TTL_MS, Math.floor(parsed)));
}

/** Clamp negative auth cache TTL (401/403) to <= 3s (default 3s). */
export function parseAuthNegativeCacheTtlMs(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_AUTH_NEGATIVE_CACHE_TTL_MS;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AUTH_NEGATIVE_CACHE_TTL_MS;
  return Math.min(MAX_AUTH_NEGATIVE_CACHE_TTL_MS, Math.floor(parsed));
}

/** Clamp catalog cache TTL to [0, 300s] (default 60s; 0 disables). */
export function parseCatalogCacheTtlMs(raw: number | string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_CATALOG_CACHE_TTL_MS;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_CATALOG_CACHE_TTL_MS;
  return Math.min(MAX_CATALOG_CACHE_TTL_MS, Math.floor(parsed));
}

export function estimateJsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return 0;
  }
}

export interface CatalogReadCache {
  getOrLoad<T>(
    key: string,
    loader: () => Promise<T>,
    ttlMs: number,
  ): Promise<T>;
}

export function createCatalogReadCache(options?: {
  maxEntries?: number;
  maxBytes?: number;
  clock?: () => number;
}): CatalogReadCache & { readonly size: number; readonly bytes: number; clear: () => void } {
  const inner = new BoundedSingleflightCache<unknown>({
    maxEntries: options?.maxEntries ?? DEFAULT_CATALOG_CACHE_MAX_ENTRIES,
    maxBytes: options?.maxBytes ?? DEFAULT_CATALOG_CACHE_MAX_BYTES,
    ...(options?.clock === undefined ? {} : { clock: options.clock }),
  });
  return {
    get size() {
      return inner.size;
    },
    get bytes() {
      return inner.bytes;
    },
    clear() {
      inner.clear();
    },
    getOrLoad<T>(key: string, loader: () => Promise<T>, ttlMs: number): Promise<T> {
      return inner.getOrLoad(
        key,
        loader,
        () => ttlMs,
        estimateJsonBytes,
      ) as Promise<T>;
    },
  };
}
