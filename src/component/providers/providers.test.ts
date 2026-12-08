import { afterEach, describe, expect, type Mock, test, vi } from "vitest";

import {
  decryptWebPush,
  generateP8,
  generateRsa,
  generateSubscription,
  generateVapid,
  reply,
  verifyJwt,
} from "../../testing/fixtures.js";
import { toBytes } from "../crypto/codec.js";
import type { Sealed } from "../crypto/token_seal.js";
import {
  actionDeps,
  type Job,
  parseSendResult,
  runSender,
  type SenderDeps,
} from "../senders.js";

import { apnsHeaders, apnsHost, classifyApns, sendApns } from "./apns.js";
import { classifyFcm, mintGoogleToken, sendFcm } from "./fcm.js";
import {
  backoffDelay,
  parseRetryAfter,
  providerFetch,
  readJson,
} from "./http.js";
import {
  isConfigured,
  type PushVariables,
  readApns,
  readFcm,
  readVapid,
} from "./keys.js";
import {
  buildApnsPayload,
  buildFcmMessage,
  buildWebPushPayload,
  deepMerge,
  findOversize,
  isSilent,
  parseRawJson,
  type PushContent,
} from "./payload.js";
import {
  createTokenCache,
  type Minted,
  type StoredToken,
  type TokenCache,
  type TokenSlot,
  type TokenStorage,
} from "./token_cache.js";
import { classifyWebPush, sendWebPush, webPushTopic } from "./web_push.js";

const NOW = 1_800_000_000_000;

/**
 * Component variables, given as [environment variable name, value] pairs.
 * @param entries - The pairs.
 * @returns The variables.
 */
function variables(
  entries: readonly (readonly [keyof PushVariables, string])[],
): PushVariables {
  return Object.fromEntries(entries);
}

/**
 * A JSON object in a provider's own field names (Google uses snake_case), given
 * as [field, value] pairs.
 * @param entries - The pairs.
 * @returns The object.
 */
function wire(
  entries: readonly (readonly [string, unknown])[],
): Record<string, unknown> {
  return Object.fromEntries(entries);
}
const now = (): number => NOW;
const content = (over: Partial<PushContent> = {}): PushContent => ({
  body: "Ticket 42",
  data: { count: 2, ticketRef: "42", urgent: true },
  options: { priority: "high", ttlSeconds: 3600 },
  title: "Support replied",
  ...over,
});

/** Content with no title and no body: a silent push. */
function silentContent(over: Partial<PushContent> = {}): PushContent {
  const { body, title, ...rest } = content(over);
  return rest;
}

/** In-memory token storage that behaves like the storeToken mutation. */
function memoryStorage(
  clock: () => number = now,
): TokenStorage & { rows: Map<string, StoredToken & { mintedAt: number }> } {
  const rows = new Map<string, StoredToken & { mintedAt: number }>();
  return {
    drop: (slot) => {
      rows.delete(slotKey(slot));
      return Promise.resolve();
    },
    load: (slot) => Promise.resolve(rows.get(slotKey(slot)) ?? null),
    rows,
    store: (slot, row): Promise<Sealed> => {
      const existing = rows.get(slotKey(slot));
      if (existing && existing.refreshAfter > clock())
        return Promise.resolve(existing);
      rows.set(slotKey(slot), row);
      return Promise.resolve(row);
    },
  };
}

/**
 * The storage key of a token slot, as the storeToken mutation builds it.
 * @param slot - The slot.
 * @returns The key.
 */
function slotKey(slot: TokenSlot): string {
  return `${slot.credentialRef}|${slot.audience ?? ""}`;
}

/**
 * A mint that fails with a retry.
 * @returns The failed mint.
 */
function failingMint(): Promise<Minted> {
  return Promise.resolve({ ok: false, result: { code: "X", status: "retry" } });
}

/**
 * A mint of this token, to reuse for 1 second and expiring after 2.
 * @param token - The token.
 * @returns The mint function.
 */
function mintOf(token: string): () => Promise<Minted> {
  return () =>
    Promise.resolve({
      expiresAt: NOW + 2000,
      ok: true,
      refreshAfter: NOW + 1000,
      token,
    });
}

/**
 * Response headers.
 * @param values - Header values by name.
 * @returns The headers.
 */
function responseHeaders(values: Record<string, string> = {}): Headers {
  return new Headers(values);
}

type FetchMock = Mock<(url: string, init: RequestInit) => Promise<Response>>;

function stubFetch(...responses: (Error | Response)[]): FetchMock {
  const fn: FetchMock = vi.fn(() => {
    const next = responses.shift() ?? reply(500);
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

/** The url and init of one recorded fetch call. */
function fetchCall(mock: FetchMock, index: number): [string, RequestInit] {
  const call = mock.mock.calls[index];
  if (!call) throw new Error(`no fetch call ${String(index)}`);
  return call;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("payload builders", () => {
  test("APNs: alert, data beside aps, typed overrides, rawJson merged last", () => {
    const payload = buildApnsPayload(
      content({
        options: {
          badge: 3,
          category: "REPLY",
          priority: "high",
          sound: "ping",
        },
        overrides: {
          apns: {
            interruptionLevel: "time-sensitive",
            mutableContent: true,
            rawJson: '{"aps":{"relevance-score":0.8}}',
            threadId: "42",
          },
        },
      }),
    );
    expect(payload).toEqual({
      aps: {
        alert: { body: "Ticket 42", title: "Support replied" },
        badge: 3,
        category: "REPLY",
        "interruption-level": "time-sensitive",
        "mutable-content": 1,
        "relevance-score": 0.8,
        sound: "ping",
        "thread-id": "42",
      },
      count: 2,
      ticketRef: "42",
      urgent: true,
    });
    expect(buildApnsPayload(silentContent({ data: {} }))).toEqual({
      aps: { "content-available": 1 },
    });
  });

  test("FCM: strings for data, android options, data-only when silent, rawJson cannot retarget", () => {
    const message = buildFcmMessage(
      content({
        options: {
          category: "support",
          collapseKey: "ticket:42",
          priority: "normal",
          sound: "ping",
        },
        overrides: {
          fcm: {
            channelId: "replies",
            rawJson:
              '{"android":{"notification":{"color":"#ff0000"}},"topic":"all","condition":"x"}',
          },
        },
      }),
      "device-token",
      60,
    );
    expect(message).toEqual({
      android: wire([
        ["collapse_key", "ticket:42"],
        [
          "notification",
          wire([
            ["channel_id", "replies"],
            ["color", "#ff0000"],
            ["sound", "ping"],
          ]),
        ],
        ["priority", "NORMAL"],
        ["ttl", "60s"],
      ]),
      data: { count: "2", ticketRef: "42", urgent: "true" },
      notification: { body: "Ticket 42", title: "Support replied" },
      token: "device-token",
    });
    expect(buildFcmMessage(silentContent({ data: {} }), "t", 0)).toEqual({
      android: { priority: "HIGH", ttl: "0s" },
      token: "t",
    });
    expect(
      buildFcmMessage(content({ options: { priority: "high" } }), "t", 1)
        .android,
    ).toEqual({ priority: "HIGH", ttl: "1s" });
  });

  test("Web Push: JSON for the service worker", () => {
    expect(
      buildWebPushPayload(
        content({
          options: { badge: 1, collapseKey: "k", priority: "high" },
          overrides: {
            webpush: {
              icon: "/i.png",
              rawJson: '{"actions":[]}',
              url: "/t/42",
            },
          },
        }),
      ),
    ).toEqual({
      actions: [],
      badge: 1,
      body: "Ticket 42",
      data: { count: 2, ticketRef: "42", urgent: true },
      icon: "/i.png",
      tag: "k",
      title: "Support replied",
      url: "/t/42",
    });
  });

  test("rawJson parsing, merging and silence", () => {
    expect(parseRawJson()).toBeUndefined();
    expect(parseRawJson("[1]")).toBeNull();
    expect(parseRawJson("{bad")).toBeNull();
    expect(parseRawJson(`{"a":"${"x".repeat(5000)}"}`)).toBeNull();
    expect(
      deepMerge(
        { a: { b: 1, c: 2 }, d: [1] },
        { a: { b: 3 }, d: [2], e: null },
      ),
    ).toEqual({ a: { b: 3, c: 2 }, d: [2], e: null });
    // `__proto__` is dropped and changes neither the prototype nor how later keys merge;
    // keys named like other Object.prototype members are merged as plain keys.
    const merged = deepMerge(
      { a: 1, toString: { x: 1 } },
      parseRawJson(
        '{"__proto__":{"b":2,"extra":{"p":1}},"constructor":{"c":3},"toString":{"y":2},"extra":{"q":2}}',
      ) ?? {},
    );
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(JSON.stringify(merged)).toBe(
      '{"a":1,"toString":{"x":1,"y":2},"constructor":{"c":3},"extra":{"q":2}}',
    );
    expect(isSilent({ body: "", title: "" })).toBe(true);
    expect(isSilent({ body: "x" })).toBe(false);
  });

  test("payload JSON keeps its key order on the wire", () => {
    const full = content({
      data: { k: "v", n: 2 },
      options: {
        badge: 3,
        category: "cat",
        collapseKey: "c",
        priority: "high",
        sound: "s",
        ttlSeconds: 60,
      },
      overrides: {
        apns: {
          interruptionLevel: "active",
          mutableContent: true,
          threadId: "th",
        },
        fcm: { channelId: "ch" },
        webpush: { icon: "i", url: "u" },
      },
    });
    expect(JSON.stringify(buildApnsPayload(full))).toBe(
      '{"k":"v","n":2,"aps":{"alert":{"title":"Support replied","body":"Ticket 42"},"badge":3,"sound":"s","category":"cat","thread-id":"th","interruption-level":"active","mutable-content":1}}',
    );
    expect(JSON.stringify(buildFcmMessage(full, "tok", 60))).toBe(
      '{"notification":{"title":"Support replied","body":"Ticket 42"},"data":{"k":"v","n":"2"},"android":{"priority":"HIGH","ttl":"60s","collapse_key":"c","notification":{"sound":"s","channel_id":"ch"}},"token":"tok"}',
    );
    expect(JSON.stringify(buildWebPushPayload(full))).toBe(
      '{"title":"Support replied","body":"Ticket 42","data":{"k":"v","n":2},"icon":"i","url":"u","badge":3,"tag":"c"}',
    );
    const silent = silentContent({ data: {} });
    expect(JSON.stringify(buildApnsPayload(silent))).toBe(
      '{"aps":{"content-available":1}}',
    );
  });

  test("size is checked per platform after rawJson is merged", () => {
    const all = new Set(["apns", "fcm", "webpush"]);
    expect(findOversize(content(), all)).toBeNull();
    expect(
      findOversize(content({ options: { priority: "high" } }), all),
    ).toBeNull();
    const big = `{"pad":"${"x".repeat(4000)}"}`;
    expect(
      findOversize(content({ overrides: { apns: { rawJson: big } } }), all),
    ).toMatchObject({ limit: 4096, platform: "apns" });
    expect(
      findOversize(
        content({ overrides: { apns: { rawJson: big } } }),
        new Set(["fcm"]),
      ),
    ).toBeNull();
    expect(
      findOversize(content({ overrides: { fcm: { rawJson: big } } }), all),
    ).toMatchObject({ platform: "fcm" });
    const nearLimit = `{"pad":"${"x".repeat(3990)}"}`;
    expect(
      findOversize(
        silentContent({
          body: "Ticket 42",
          data: {},
          overrides: { webpush: { rawJson: nearLimit } },
        }),
        all,
      ),
    ).toMatchObject({
      limit: 3993,
      platform: "webpush",
    });
  });
});

describe("http helpers", () => {
  test("Retry-After as seconds or a date, clamped", () => {
    expect(parseRetryAfter(null, NOW)).toBeUndefined();
    expect(parseRetryAfter("120", NOW)).toBe(120_000);
    expect(parseRetryAfter("0", NOW)).toBe(1000);
    expect(parseRetryAfter(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(
      30_000,
    );
    expect(parseRetryAfter("9999999", NOW)).toBe(86_400_000);
    expect(parseRetryAfter("soon", NOW)).toBeUndefined();
  });

  test("backoff starts at one minute and doubles, capped at 30 minutes", () => {
    expect([0, 1, 2, 3, 10].map((n) => backoffDelay(n))).toEqual([
      60_000, 60_000, 120_000, 240_000, 1_800_000,
    ]);
  });

  test("a network error and a timeout become retries", async () => {
    stubFetch(new TypeError("connection reset"));
    expect(await providerFetch("https://x.test", {})).toEqual({
      ok: false,
      result: { code: "NETWORK_ERROR", status: "retry" },
    });
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    const pending = providerFetch("https://x.test", {});
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await pending).toEqual({
      ok: false,
      result: { code: "TIMEOUT", status: "retry" },
    });
    expect(await readJson(reply(200, "not json"))).toBeNull();
  });

  test("redirects are not followed, so credentials only go to the given URL", async () => {
    const fetchMock = stubFetch(
      reply(307, "", { location: "https://elsewhere.example/" }),
    );
    const outcome = await providerFetch("https://push.example/s", {
      headers: { authorization: "secret" },
    });
    expect(outcome.ok && outcome.response.status).toBe(307);
    expect(fetchCall(fetchMock, 0)[1].redirect).toBe("manual");
  });
});

describe("keys from component env", () => {
  test("presence and parsing", async () => {
    expect(isConfigured({}, "apns")).toBe(false);
    expect(
      isConfigured(
        variables([
          ["APNS_SANDBOX_KEY_ID", "S"],
          ["APNS_SANDBOX_KEY_P8", "k"],
          ["APNS_TEAM_ID", "T"],
        ]),
        "apns",
      ),
    ).toBe(true);
    expect(
      isConfigured(variables([["FCM_SERVICE_ACCOUNT_JSON", "{}"]]), "fcm"),
    ).toBe(true);
    expect(
      isConfigured(
        variables([
          ["VAPID_PRIVATE_KEY", "b"],
          ["VAPID_PUBLIC_KEY", "a"],
        ]),
        "webpush",
      ),
    ).toBe(false);
    const environment: PushVariables = variables([
      ["APNS_KEY_ID", "M"],
      ["APNS_KEY_P8", "main"],
      ["APNS_SANDBOX_KEY_ID", "S"],
      ["APNS_SANDBOX_KEY_P8", "sand"],
      ["APNS_TEAM_ID", "T"],
    ]);
    expect(await readApns(environment, "sandbox")).toMatchObject({
      ok: true,
      value: { keyId: "S", pemText: "sand" },
    });
    expect(await readApns(environment, "production")).toMatchObject({
      ok: true,
      value: { keyId: "M", pemText: "main" },
    });
    expect(
      await readApns(
        variables([
          ["APNS_KEY_ID", "M"],
          ["APNS_KEY_P8", "main"],
          ["APNS_TEAM_ID", "T"],
        ]),
        "sandbox",
      ),
    ).toMatchObject({ value: { keyId: "M" } });
    expect(await readApns({}, "production")).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      ok: false,
    });
    expect(await readFcm({})).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      ok: false,
    });
    expect(
      await readFcm(variables([["FCM_SERVICE_ACCOUNT_JSON", "not json"]])),
    ).toEqual({
      code: "CREDENTIALS_INVALID",
      ok: false,
    });
    expect(
      await readFcm(variables([["FCM_SERVICE_ACCOUNT_JSON", "[]"]])),
    ).toEqual({
      code: "CREDENTIALS_INVALID",
      ok: false,
    });
    expect(
      await readFcm(
        variables([
          [
            "FCM_SERVICE_ACCOUNT_JSON",
            JSON.stringify(
              wire([
                ["client_email", "e"],
                ["project_id", "p"],
              ]),
            ),
          ],
        ]),
      ),
    ).toEqual({
      code: "CREDENTIALS_INVALID",
      ok: false,
    });
    const withUri = (tokenUri: string): PushVariables =>
      variables([
        [
          "FCM_SERVICE_ACCOUNT_JSON",
          JSON.stringify(
            wire([
              ["client_email", "e"],
              ["private_key", "k"],
              ["project_id", "p"],
              ["token_uri", tokenUri],
            ]),
          ),
        ],
      ]);
    expect(
      await readFcm(withUri("https://attacker.example/token")),
    ).toMatchObject({
      ok: true,
      value: { tokenUri: "https://oauth2.googleapis.com/token" },
    });
    expect(
      await readFcm(
        variables([
          [
            "FCM_SERVICE_ACCOUNT_JSON",
            JSON.stringify(
              wire([
                ["client_email", "e"],
                ["private_key", "k"],
                ["private_key_id", "kid"],
                ["project_id", "p"],
              ]),
            ),
          ],
        ]),
      ),
    ).toMatchObject({
      ok: true,
      value: { tokenUri: "https://oauth2.googleapis.com/token" },
    });
    expect(
      await readFcm(
        variables([
          [
            "FCM_SERVICE_ACCOUNT_JSON",
            JSON.stringify(
              wire([
                ["client_email", "e"],
                ["private_key", "k"],
                ["project_id", "p"],
              ]),
            ),
          ],
        ]),
      ),
    ).toMatchObject({ ok: true });
    expect(await readVapid({})).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      ok: false,
    });
    expect(
      await readVapid(
        variables([
          ["VAPID_PRIVATE_KEY", "b"],
          ["VAPID_PUBLIC_KEY", "a"],
          ["VAPID_SUBJECT", "someone"],
        ]),
      ),
    ).toEqual({ code: "CREDENTIALS_INVALID", ok: false });
    expect(
      await readVapid(
        variables([
          ["VAPID_PRIVATE_KEY", "b"],
          ["VAPID_PUBLIC_KEY", "a"],
          ["VAPID_SUBJECT", "https://example.com"],
        ]),
      ),
    ).toMatchObject({ ok: true });
  });
});

describe("token cache", () => {
  test("reuses until refreshAfter, refreshes after, falls back to an unexpired token when a refresh fails", async () => {
    let clock = NOW;
    const storage = memoryStorage(() => clock);
    const cache = createTokenCache(storage, () => clock);
    const slot = { credentialRef: "ref" };
    let n = 0;
    const mint = vi.fn(() =>
      Promise.resolve({
        expiresAt: clock + 2000,
        ok: true as const,
        refreshAfter: clock + 1000,
        token: `token-${String(++n)}`,
      }),
    );
    expect(await cache.get(slot, "secret", mint)).toEqual({
      ok: true,
      token: "token-1",
    });
    expect(await cache.get(slot, "secret", mint)).toEqual({
      ok: true,
      token: "token-1",
    });
    expect(mint).toHaveBeenCalledTimes(1);
    const stored = storage.rows.get("ref|");
    expect(
      new TextDecoder().decode(toBytes(stored?.cipher ?? new ArrayBuffer(0))),
    ).not.toContain("token-1");
    clock += 1500;
    expect(await cache.get(slot, "secret", failingMint)).toEqual({
      ok: true,
      token: "token-1",
    });
    clock += 1000;
    expect(await cache.get(slot, "secret", failingMint)).toEqual({
      ok: false,
      result: { code: "X", status: "retry" },
    });
    expect(await cache.get(slot, "secret", mint)).toEqual({
      ok: true,
      token: "token-2",
    });
    await cache.drop(slot);
    expect(storage.rows.size).toBe(0);
  });

  test("two senders minting at once converge on the first stored token", async () => {
    const storage = memoryStorage();
    const a = createTokenCache(storage, now);
    const b = createTokenCache(storage, now);
    const slot = { audience: "https://push.example", credentialRef: "ref" };
    const [first, second] = await Promise.all([
      a.get(slot, "s", mintOf("A")),
      b.get(slot, "s", mintOf("B")),
    ]);
    expect(first).toEqual(second);
    expect(storage.rows.size).toBe(1);
  });

  test("a stored token that cannot be opened (another secret) falls back to the one just minted", async () => {
    const storage: TokenStorage = {
      ...memoryStorage(),
      store: () =>
        Promise.resolve({
          cipher: new ArrayBuffer(32),
          iv: new ArrayBuffer(12),
        }),
    };
    const cache = createTokenCache(storage, now);
    const minted = mintOf("A");
    expect(await cache.get({ credentialRef: "ref" }, "s", minted)).toEqual({
      ok: true,
      token: "A",
    });
  });

  test("a fresh stored row that cannot be opened is dropped before minting, so the new token is stored", async () => {
    const storage = memoryStorage();
    storage.rows.set("ref|", {
      cipher: new ArrayBuffer(32),
      expiresAt: NOW + 2000,
      iv: new ArrayBuffer(12),
      mintedAt: NOW,
      refreshAfter: NOW + 1000,
    });
    const cache = createTokenCache(storage, now);
    const minted = vi.fn(mintOf("B"));
    expect(await cache.get({ credentialRef: "ref" }, "s", minted)).toEqual({
      ok: true,
      token: "B",
    });
    expect(await cache.get({ credentialRef: "ref" }, "s", minted)).toEqual({
      ok: true,
      token: "B",
    });
    expect(minted).toHaveBeenCalledTimes(1);
  });
});

function fakeCache(
  token = "cached-token",
): TokenCache & { drop: ReturnType<typeof vi.fn> } {
  return {
    drop: vi.fn(() => Promise.resolve()),
    get: async (_slot, _secret, mint) => {
      const minted = await mint();
      return minted.ok ? { ok: true, token } : minted;
    },
  };
}

describe("APNs sender", () => {
  const job = {
    content: content(),
    environment: "sandbox" as const,
    expiresAt: NOW + 3_600_000,
    messageId: "msg1",
    token: "abc123",
    topic: "com.example.app",
  };

  test("headers and hosts", () => {
    expect(apnsHost("production")).toBe("api.push.apple.com");
    expect(apnsHeaders(job, "jwt")).toEqual({
      "apns-collapse-id": "msg1",
      "apns-expiration": String(Math.floor((NOW + 3_600_000) / 1000)),
      "apns-priority": "10",
      "apns-push-type": "alert",
      "apns-topic": "com.example.app",
      authorization: "bearer jwt",
      "content-type": "application/json",
    });
    const silent = apnsHeaders(
      {
        ...job,
        content: silentContent({
          options: { collapseKey: "k", priority: "high", ttlSeconds: 0 },
        }),
      },
      "jwt",
    );
    expect(silent).toMatchObject({
      "apns-collapse-id": "k",
      "apns-expiration": "0",
      "apns-priority": "5",
      "apns-push-type": "background",
    });
  });

  test("classifies recorded responses", () => {
    expect(
      classifyApns(
        {
          body: null,
          headers: responseHeaders({ "apns-id": "eabeae54" }),
          status: 200,
        },
        NOW,
      ),
    ).toEqual({
      httpStatus: 200,
      providerMessageId: "eabeae54",
      status: "sent",
    });
    expect(
      classifyApns(
        { body: null, headers: responseHeaders(), status: 200 },
        NOW,
      ),
    ).toEqual({
      httpStatus: 200,
      providerMessageId: undefined,
      status: "sent",
    });
    expect(
      classifyApns(
        {
          body: { reason: "BadDeviceToken" },
          headers: responseHeaders(),
          status: 400,
        },
        NOW,
      ),
    ).toEqual({
      code: "BadDeviceToken",
      httpStatus: 400,
      invalidSince: undefined,
      status: "invalid",
    });
    expect(
      classifyApns(
        {
          body: { reason: "Unregistered", timestamp: 1234 },
          headers: responseHeaders(),
          status: 410,
        },
        NOW,
      ),
    ).toEqual({
      code: "Unregistered",
      httpStatus: 410,
      invalidSince: 1234,
      status: "invalid",
    });
    expect(
      classifyApns(
        {
          body: { reason: "BadTopic" },
          headers: responseHeaders(),
          status: 400,
        },
        NOW,
      ),
    ).toEqual({
      code: "BadTopic",
      httpStatus: 400,
      status: "failed",
    });
    expect(
      classifyApns(
        {
          body: { reason: "ExpiredProviderToken" },
          headers: responseHeaders(),
          status: 403,
        },
        NOW,
      ),
    ).toEqual({
      code: "ExpiredProviderToken",
      httpStatus: 403,
      status: "retry",
    });
    expect(
      classifyApns(
        {
          body: { reason: "InvalidProviderToken" },
          headers: responseHeaders(),
          status: 403,
        },
        NOW,
      ).status,
    ).toBe("failed");
    expect(
      classifyApns(
        {
          body: { reason: "PayloadTooLarge" },
          headers: responseHeaders(),
          status: 413,
        },
        NOW,
      ).status,
    ).toBe("failed");
    expect(
      classifyApns(
        {
          body: { reason: "TooManyRequests" },
          headers: responseHeaders({ "retry-after": "30" }),
          status: 429,
        },
        NOW,
      ),
    ).toEqual({
      code: "TooManyRequests",
      delayMs: 30_000,
      httpStatus: 429,
      status: "retry",
    });
    expect(
      classifyApns(
        {
          body: { reason: "TooManyRequests" },
          headers: responseHeaders(),
          status: 429,
        },
        NOW,
      ),
    ).toStrictEqual({
      code: "TooManyRequests",
      httpStatus: 429,
      status: "retry",
    });
    expect(
      classifyApns(
        {
          body: { reason: "ServiceUnavailable" },
          headers: responseHeaders(),
          status: 503,
        },
        NOW,
      ),
    ).toEqual({
      code: "ServiceUnavailable",
      delayMs: 900_000,
      httpStatus: 503,
      status: "retry",
    });
    expect(
      classifyApns(
        { body: "garbage", headers: responseHeaders(), status: 502 },
        NOW,
      ),
    ).toMatchObject({
      code: "HTTP_502",
      status: "retry",
    });
  });

  test("signs a token with the .p8 key and posts to the right host", async () => {
    const p8 = await generateP8();
    const environment = variables([
      ["APNS_KEY_ID", "KEYID"],
      ["APNS_KEY_P8", p8.pem],
      ["APNS_TEAM_ID", "TEAMID"],
    ]);
    const fetchMock = stubFetch(reply(200, "", { "apns-id": "id-1" }));
    let signed = "";
    const cache: TokenCache = {
      drop: () => Promise.resolve(),
      get: async (_slot, _secret, mint) => {
        const minted = await mint();
        if (minted.ok) signed = minted.token;
        return minted.ok ? { ok: true, token: minted.token } : minted;
      },
    };
    expect(
      await sendApns(job, { cache: cache, now: now, variables: environment }),
    ).toEqual({
      httpStatus: 200,
      providerMessageId: "id-1",
      status: "sent",
    });
    const verified = await verifyJwt(signed, p8.publicKey);
    expect(verified).toMatchObject({
      claims: { iat: NOW / 1000, iss: "TEAMID" },
      header: { alg: "ES256", kid: "KEYID" },
      valid: true,
    });
    // The token's claims JSON keeps its key order.
    expect(Object.keys(verified.claims)).toEqual(["iss", "iat"]);
    const [url, init] = fetchCall(fetchMock, 0);
    expect(url).toBe("https://api.sandbox.push.apple.com/3/device/abc123");
    expect(JSON.parse(String(init.body))).toMatchObject({
      aps: { alert: { title: "Support replied" } },
    });
  });

  test("drops the cached token on ExpiredProviderToken; refuses a broken key; reports missing keys", async () => {
    const p8 = await generateP8();
    const environment = variables([
      ["APNS_KEY_ID", "K"],
      ["APNS_KEY_P8", p8.pem],
      ["APNS_TEAM_ID", "T"],
    ]);
    stubFetch(reply(403, { reason: "ExpiredProviderToken" }));
    const cache = fakeCache();
    expect(
      await sendApns(job, { cache: cache, now: now, variables: environment }),
    ).toMatchObject({
      code: "ExpiredProviderToken",
      status: "retry",
    });
    expect(cache.drop).toHaveBeenCalledTimes(1);
    expect(
      await sendApns(job, {
        cache: fakeCache(),
        now: now,
        variables: {
          ...environment,
          ...variables([["APNS_KEY_P8", "garbage"]]),
        },
      }),
    ).toEqual({ code: "CREDENTIALS_INVALID", status: "failed" });
    expect(
      await sendApns(job, { cache: fakeCache(), now: now, variables: {} }),
    ).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      status: "failed",
    });
    stubFetch(new TypeError("reset"));
    expect(
      await sendApns(job, {
        cache: fakeCache(),
        now: now,
        variables: environment,
      }),
    ).toEqual({
      code: "NETWORK_ERROR",
      status: "retry",
    });
  });
});

/**
 * An FCM service account with a fresh RSA key.
 * @returns The component variables and the public key to verify with.
 */
async function serviceAccount(): Promise<{
  env: PushVariables;
  publicKey: CryptoKey;
}> {
  const rsa = await generateRsa();
  const json = JSON.stringify(
    wire([
      ["client_email", "svc@demo.example"],
      ["private_key", rsa.pem],
      ["private_key_id", "k1"],
      ["project_id", "demo-project"],
    ]),
  );
  return {
    env: variables([["FCM_SERVICE_ACCOUNT_JSON", json]]),
    publicKey: rsa.publicKey,
  };
}
/**
 * An FCM error answer body.
 * @param status - The Google status.
 * @param details - The error details.
 * @returns The body.
 */
function fcmErrorBody(status: string, details: unknown[] = []) {
  return { error: { details, status } };
}

/**
 * An FcmError detail.
 * @param code - The FCM error code.
 * @returns The detail.
 */
function fcmErrorDetail(code: string) {
  return {
    "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError",
    errorCode: code,
  };
}

describe("FCM sender", () => {
  test("classifies recorded responses", () => {
    expect(
      classifyFcm(
        {
          body: { name: "projects/p/messages/1" },
          headers: responseHeaders(),
          status: 200,
        },
        NOW,
      ),
    ).toEqual({
      httpStatus: 200,
      providerMessageId: "projects/p/messages/1",
      status: "sent",
    });
    expect(
      classifyFcm({ body: {}, headers: responseHeaders(), status: 200 }, NOW),
    ).toStrictEqual({
      httpStatus: 200,
      status: "sent",
    });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("NOT_FOUND", [fcmErrorDetail("UNREGISTERED")]),
          headers: responseHeaders(),
          status: 404,
        },
        NOW,
      ),
    ).toEqual({ code: "UNREGISTERED", httpStatus: 404, status: "invalid" });
    const badToken = fcmErrorBody("INVALID_ARGUMENT", [
      fcmErrorDetail("INVALID_ARGUMENT"),
      { fieldViolations: [{ field: "message.token" }] },
    ]);
    expect(
      classifyFcm(
        { body: badToken, headers: responseHeaders(), status: 400 },
        NOW,
      ),
    ).toEqual({
      code: "INVALID_ARGUMENT",
      httpStatus: 400,
      status: "invalid",
    });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("INVALID_ARGUMENT", [
            { fieldViolations: [{ field: "message.android.ttl" }] },
          ]),
          headers: responseHeaders(),
          status: 400,
        },
        NOW,
      ),
    ).toEqual({ code: "INVALID_ARGUMENT", httpStatus: 400, status: "failed" });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("RESOURCE_EXHAUSTED", [
            fcmErrorDetail("QUOTA_EXCEEDED"),
          ]),
          headers: responseHeaders(),
          status: 429,
        },
        NOW,
      ),
    ).toEqual({
      code: "QUOTA_EXCEEDED",
      delayMs: 60_000,
      httpStatus: 429,
      status: "retry",
    });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("UNAVAILABLE", [fcmErrorDetail("UNAVAILABLE")]),
          headers: responseHeaders(),
          status: 503,
        },
        NOW,
      ),
    ).toStrictEqual({ code: "UNAVAILABLE", httpStatus: 503, status: "retry" });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("UNAVAILABLE", [fcmErrorDetail("UNAVAILABLE")]),
          headers: responseHeaders({ "retry-after": "20" }),
          status: 503,
        },
        NOW,
      ),
    ).toEqual({
      code: "UNAVAILABLE",
      delayMs: 20_000,
      httpStatus: 503,
      status: "retry",
    });
    expect(
      classifyFcm(
        {
          body: fcmErrorBody("UNAUTHENTICATED"),
          headers: responseHeaders(),
          status: 401,
        },
        NOW,
      ),
    ).toEqual({
      code: "UNAUTHENTICATED",
      httpStatus: 401,
      status: "retry",
    });
    expect(
      classifyFcm({ body: "x", headers: responseHeaders(), status: 403 }, NOW),
    ).toEqual({
      code: "HTTP_403",
      httpStatus: 403,
      status: "failed",
    });
  });

  test("exchanges an RS256 assertion for an access token, then sends", async () => {
    const { env, publicKey } = await serviceAccount();
    const fetchMock = stubFetch(
      reply(
        200,
        wire([
          ["access_token", "ya29.fake"],
          ["expires_in", 3599],
        ]),
      ),
      reply(200, { name: "projects/demo-project/messages/7" }),
    );
    const cache = createTokenCache(memoryStorage(), now);
    const result = await sendFcm(
      { content: content(), expiresAt: NOW + 600_000, token: "fcm-token" },
      { cache: cache, now: now, variables: env },
    );
    expect(result).toEqual({
      httpStatus: 200,
      providerMessageId: "projects/demo-project/messages/7",
      status: "sent",
    });
    const [tokenUrl, tokenInit] = fetchCall(fetchMock, 0);
    expect(tokenUrl).toBe("https://oauth2.googleapis.com/token");
    const form = new URLSearchParams(String(tokenInit.body));
    // The form and the token's claims JSON keep their key order.
    expect([...form.keys()]).toEqual(["grant_type", "assertion"]);
    const assertion = form.get("assertion") ?? "";
    const verified = await verifyJwt(assertion, publicKey);
    expect(verified).toMatchObject({
      claims: {
        aud: "https://oauth2.googleapis.com/token",
        iss: "svc@demo.example",
        scope: "https://www.googleapis.com/auth/firebase.messaging",
      },
      valid: true,
    });
    expect(Object.keys(verified.claims)).toEqual([
      "iss",
      "scope",
      "aud",
      "iat",
      "exp",
    ]);
    const [sendUrl, sendInit] = fetchCall(fetchMock, 1);
    expect(sendUrl).toBe(
      "https://fcm.googleapis.com/v1/projects/demo-project/messages:send",
    );
    expect(new Headers(sendInit.headers).get("authorization")).toBe(
      "Bearer ya29.fake",
    );
    expect(JSON.parse(String(sendInit.body))).toMatchObject({
      message: { android: { ttl: "600s" }, token: "fcm-token" },
    });
  });

  test("token exchange failures, 401 drops the token, zero TTL", async () => {
    const { env } = await serviceAccount();
    const key = await readFcm(env);
    if (!key.ok) throw new Error("fixture");
    stubFetch(reply(400, { error: "invalid_grant" }));
    expect(await mintGoogleToken(key.value, now)).toEqual({
      ok: false,
      result: {
        code: "CREDENTIALS_INVALID",
        httpStatus: 400,
        status: "failed",
      },
    });
    stubFetch(reply(503));
    expect(await mintGoogleToken(key.value, now)).toMatchObject({
      ok: false,
      result: { status: "retry" },
    });
    stubFetch(new TypeError("reset"));
    expect(await mintGoogleToken(key.value, now)).toMatchObject({
      ok: false,
      result: { code: "NETWORK_ERROR", status: "retry" },
    });
    stubFetch(reply(200, wire([["access_token", "t"]])));
    expect(await mintGoogleToken(key.value, now)).toMatchObject({
      expiresAt: NOW + 3_600_000,
      ok: true,
    });
    expect(
      await mintGoogleToken({ ...key.value, privateKey: "garbage" }, now),
    ).toEqual({
      ok: false,
      result: { code: "CREDENTIALS_INVALID", status: "failed" },
    });

    const cache = fakeCache();
    const fetchMock = stubFetch(
      reply(200, wire([["access_token", "t"]])),
      reply(401, { error: { status: "UNAUTHENTICATED" } }),
    );
    expect(
      await sendFcm(
        {
          content: content({ options: { priority: "normal", ttlSeconds: 0 } }),
          expiresAt: NOW + 1,
          token: "x",
        },
        { cache: cache, now: now, variables: env },
      ),
    ).toMatchObject({ status: "retry" });
    expect(cache.drop).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(String(fetchCall(fetchMock, 1)[1].body)).message.android.ttl,
    ).toBe("0s");
    expect(
      await sendFcm(
        { content: content(), expiresAt: NOW, token: "x" },
        { cache: cache, now: now, variables: {} },
      ),
    ).toEqual({ code: "PROVIDER_NOT_CONFIGURED", status: "failed" });
    stubFetch(reply(500));
    expect(
      await sendFcm(
        { content: content(), expiresAt: NOW, token: "x" },
        {
          cache: createTokenCache(memoryStorage(), now),
          now: now,
          variables: env,
        },
      ),
    ).toMatchObject({ status: "retry" });
    stubFetch(
      reply(200, wire([["access_token", "t"]])),
      new TypeError("reset"),
    );
    expect(
      await sendFcm(
        { content: content(), expiresAt: NOW - 5000, token: "x" },
        { cache: fakeCache(), now: now, variables: env },
      ),
    ).toEqual({ code: "NETWORK_ERROR", status: "retry" });
  });
});

describe("Web Push sender", () => {
  test("classifies recorded responses", () => {
    expect(
      classifyWebPush(
        201,
        responseHeaders({ location: "https://push.example/m/1" }),
        NOW,
      ),
    ).toEqual({
      httpStatus: 201,
      providerMessageId: "https://push.example/m/1",
      status: "sent",
    });
    expect(classifyWebPush(201, responseHeaders(), NOW).status).toBe("sent");
    expect(classifyWebPush(404, responseHeaders(), NOW)).toEqual({
      code: "NOT_FOUND",
      httpStatus: 404,
      status: "invalid",
    });
    expect(classifyWebPush(410, responseHeaders(), NOW)).toEqual({
      code: "GONE",
      httpStatus: 410,
      status: "invalid",
    });
    expect(classifyWebPush(413, responseHeaders(), NOW)).toEqual({
      code: "PAYLOAD_TOO_LARGE",
      httpStatus: 413,
      status: "failed",
    });
    expect(
      classifyWebPush(429, responseHeaders({ "retry-after": "5" }), NOW),
    ).toEqual({
      code: "HTTP_429",
      delayMs: 5000,
      httpStatus: 429,
      status: "retry",
    });
    expect(classifyWebPush(400, responseHeaders(), NOW)).toEqual({
      code: "HTTP_400",
      httpStatus: 400,
      status: "failed",
    });
    expect(classifyWebPush(401, responseHeaders(), NOW)).toEqual({
      code: "HTTP_401",
      delayMs: undefined,
      httpStatus: 401,
      status: "retry",
    });
    expect(classifyWebPush(403, responseHeaders(), NOW)).toEqual({
      code: "HTTP_403",
      delayMs: undefined,
      httpStatus: 403,
      status: "retry",
    });
  });

  test("a refused VAPID token (401 or 403) is dropped so the retry signs a new one", async () => {
    const vapid = await generateVapid();
    const sub = await generateSubscription();
    const environment = variables([
      ["VAPID_PRIVATE_KEY", vapid.privateKey],
      ["VAPID_PUBLIC_KEY", vapid.publicKey],
      ["VAPID_SUBJECT", "https://example.com"],
    ]);
    const job = {
      auth: sub.auth,
      content: content(),
      endpoint: "https://push.example/s",
      expiresAt: NOW + 60_000,
      messageId: "m",
      p256dh: sub.p256dh,
    };
    stubFetch(reply(403), reply(201));
    const cache = fakeCache();
    expect(
      await sendWebPush(job, {
        cache: cache,
        now: now,
        variables: environment,
      }),
    ).toMatchObject({
      code: "HTTP_403",
      status: "retry",
    });
    expect(cache.drop).toHaveBeenCalledWith({
      audience: "https://push.example",
      credentialRef: expect.any(String),
    });
    expect(
      await sendWebPush(job, {
        cache: cache,
        now: now,
        variables: environment,
      }),
    ).toMatchObject({
      status: "sent",
    });
    expect(cache.drop).toHaveBeenCalledTimes(1);
  });

  test("encrypts for the browser and signs VAPID for the push service origin", async () => {
    const vapid = await generateVapid();
    const sub = await generateSubscription();
    const environment = variables([
      ["VAPID_PRIVATE_KEY", vapid.privateKey],
      ["VAPID_PUBLIC_KEY", vapid.publicKey],
      ["VAPID_SUBJECT", "mailto:ops@example.com"],
    ]);
    const fetchMock = stubFetch(
      reply(201, "", { location: "https://push.example/m/9" }),
    );
    const job = {
      auth: sub.auth,
      content: content(),
      endpoint: "https://push.example/sub/abc",
      expiresAt: NOW + 120_000,
      messageId: "msg1",
      p256dh: sub.p256dh,
    };
    let signed = "";
    const cache: TokenCache = {
      drop: () => Promise.resolve(),
      get: async (slot, _s, mint) => {
        expect(slot.audience).toBe("https://push.example");
        const minted = await mint();
        if (minted.ok) signed = minted.token;
        return minted.ok ? { ok: true, token: minted.token } : minted;
      },
    };
    expect(
      await sendWebPush(job, {
        cache: cache,
        now: now,
        variables: environment,
      }),
    ).toMatchObject({
      providerMessageId: "https://push.example/m/9",
      status: "sent",
    });
    expect(await verifyJwt(signed, vapid.verifyKey)).toMatchObject({
      claims: { aud: "https://push.example", sub: "mailto:ops@example.com" },
      valid: true,
    });
    const [url, init] = fetchCall(fetchMock, 0);
    expect(url).toBe("https://push.example/sub/abc");
    const headers = new Headers(init.headers);
    expect(headers.get("authorization")).toBe(
      `vapid t=${signed}, k=${vapid.publicKey}`,
    );
    expect(headers.get("ttl")).toBe("120");
    expect(headers.get("urgency")).toBe("high");
    expect(headers.get("topic")).toBe(await webPushTopic(job));
    expect(headers.get("topic")).toHaveLength(32);
    if (!(init.body instanceof Uint8Array))
      throw new Error("expected a byte body");
    const plaintext = await decryptWebPush(init.body, sub);
    expect(JSON.parse(plaintext)).toMatchObject({
      body: "Ticket 42",
      title: "Support replied",
    });
  });

  test("bad subscription keys, missing or broken VAPID keys, network errors", async () => {
    const vapid = await generateVapid();
    const sub = await generateSubscription();
    const environment = variables([
      ["VAPID_PRIVATE_KEY", vapid.privateKey],
      ["VAPID_PUBLIC_KEY", vapid.publicKey],
      ["VAPID_SUBJECT", "https://example.com"],
    ]);
    const job = {
      auth: sub.auth,
      content: content({ options: { priority: "normal", ttlSeconds: 0 } }),
      endpoint: "https://push.example/s",
      expiresAt: NOW,
      messageId: "m",
      p256dh: sub.p256dh,
    };
    expect(
      await sendWebPush(
        { ...job, p256dh: "!!" },
        { cache: fakeCache(), now: now, variables: environment },
      ),
    ).toEqual({ code: "BAD_SUBSCRIPTION_KEYS", status: "invalid" });
    expect(
      await sendWebPush(
        { ...job, p256dh: "AAAA" },
        { cache: fakeCache(), now: now, variables: environment },
      ),
    ).toEqual({ code: "BAD_SUBSCRIPTION_KEYS", status: "invalid" });
    expect(
      await sendWebPush(job, { cache: fakeCache(), now: now, variables: {} }),
    ).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      status: "failed",
    });
    expect(
      await sendWebPush(job, {
        cache: fakeCache(),
        now: now,
        variables: {
          ...environment,
          ...variables([["VAPID_PRIVATE_KEY", "AAAA"]]),
        },
      }),
    ).toEqual({ code: "CREDENTIALS_INVALID", status: "failed" });
    const fetchMock = stubFetch(new TypeError("reset"));
    expect(
      await sendWebPush(job, {
        cache: fakeCache(),
        now: now,
        variables: environment,
      }),
    ).toEqual({
      code: "NETWORK_ERROR",
      status: "retry",
    });
    const headers = new Headers(fetchCall(fetchMock, 0)[1].headers);
    expect(headers.get("ttl")).toBe("0");
    expect(headers.get("urgency")).toBe("normal");
  });
});

/**
 * Sender dependencies with a fake token cache and no component variables.
 * @param runCustom - The custom-sender runner.
 * @returns The dependencies.
 */
function deps(runCustom: SenderDeps["runCustom"]): SenderDeps {
  return { cache: fakeCache(), now, runCustom, variables: {} };
}

describe("sender dispatch and the custom-provider contract", () => {
  const base: Job = {
    attempts: 0,
    data: {},
    deliveryId: "d1",
    device: {
      address: {
        address: "https://wns.example/c",
        platform: "custom",
        provider: "wns",
      },
      addressHash: "h",
      reassigned: false,
      status: "active",
    },
    expiresAt: NOW + 1000,
    messageId: "m1",
    options: { priority: "high" },
    provider: "wns",
    senderHandle: "function://handle",
    title: "t",
  };
  const active = (address: NonNullable<Job["device"]>["address"]): Job => ({
    ...base,
    device: {
      address,
      addressHash: "h",
      reassigned: false,
      status: "active",
    },
  });

  test("parses each sender result and refuses anything else", () => {
    expect(
      parseSendResult({
        extra: 1,
        httpStatus: 200,
        providerMessageId: "x",
        status: "sent",
      }),
    ).toEqual({ httpStatus: 200, providerMessageId: "x", status: "sent" });
    expect(
      parseSendResult({ code: "503", delayMs: 5000, status: "retry" }),
    ).toEqual({
      code: "503",
      delayMs: 5000,
      httpStatus: undefined,
      status: "retry",
    });
    expect(parseSendResult({ delayMs: -5, status: "retry" })).toStrictEqual({
      status: "retry",
    });
    expect(parseSendResult({ delayMs: 0, status: "retry" })).toMatchObject({
      delayMs: 1000,
    });
    expect(parseSendResult({ delayMs: 1e12, status: "retry" })).toMatchObject({
      delayMs: 86_400_000,
    });
    expect(
      parseSendResult({ code: "GONE", invalidSince: 5, status: "invalid" }),
    ).toMatchObject({ code: "GONE", invalidSince: 5, status: "invalid" });
    expect(parseSendResult({ code: 7, status: "failed" })).toEqual({
      code: undefined,
      httpStatus: undefined,
      status: "failed",
    });
    expect(parseSendResult({ status: "maybe" })).toBeNull();
    expect(parseSendResult(null)).toBeNull();
    expect(parseSendResult("sent")).toBeNull();
  });

  test("custom: passes the contract args, maps a throw to retry and a bad result to failed", async () => {
    const run = vi.fn(() => Promise.resolve({ status: "sent" }));
    expect(await runSender(base, deps(run))).toEqual({
      httpStatus: undefined,
      providerMessageId: undefined,
      status: "sent",
    });
    expect(run).toHaveBeenCalledWith("function://handle", {
      address: "https://wns.example/c",
      attempt: 1,
      body: undefined,
      data: {},
      deliveryId: "d1",
      messageId: "m1",
      options: { priority: "high" },
      provider: "wns",
      title: "t",
    });
    expect(
      await runSender(
        base,
        deps(() => Promise.reject(new Error("boom"))),
      ),
    ).toEqual({ code: "SENDER_ERROR", status: "retry" });
    expect(
      await runSender(
        base,
        deps(() => Promise.resolve(42)),
      ),
    ).toEqual({ code: "SENDER_BAD_RESULT", status: "failed" });
    const { senderHandle, ...unhandled } = base;
    expect(await runSender(unhandled, deps(run))).toEqual({
      code: "PROVIDER_NOT_CONFIGURED",
      status: "failed",
    });
  });

  test("never sends after expiry or to a device that is gone, disabled or invalid", async () => {
    const run = vi.fn();
    expect(await runSender({ ...base, expiresAt: NOW }, deps(run))).toEqual({
      code: "TTL_EXPIRED",
      status: "failed",
    });
    expect(await runSender({ ...base, device: null }, deps(run))).toEqual({
      code: "DEVICE_GONE",
      status: "failed",
    });
    expect(
      await runSender(
        {
          ...base,
          device: {
            address: { platform: "fcm", token: "t" },
            addressHash: "h",
            reassigned: false,
            status: "disabled",
          },
        },
        deps(run),
      ),
    ).toEqual({ code: "DEVICE_DISABLED", status: "failed" });
    expect(
      await runSender(
        {
          ...base,
          device: {
            address: { platform: "fcm", token: "t" },
            addressHash: "h",
            reassigned: false,
            status: "invalid",
          },
        },
        deps(run),
      ),
    ).toEqual({ code: "DEVICE_INVALID", status: "failed" });
    expect(
      await runSender(
        {
          ...base,
          device: {
            address: { platform: "apns", token: "t" },
            addressHash: "h",
            reassigned: false,
            status: "active",
          },
        },
        deps(run),
      ),
    ).toEqual({ code: "APP_NOT_CONFIGURED", status: "failed" });
    expect(
      await runSender(
        {
          ...base,
          device: {
            address: { platform: "fcm", token: "t" },
            addressHash: "h",
            reassigned: true,
            status: "active",
          },
        },
        deps(run),
      ),
    ).toEqual({ code: "DEVICE_REASSIGNED", status: "failed" });
    expect(run).not.toHaveBeenCalled();
  });

  test("built-in platforms dispatch to their senders", async () => {
    const run = vi.fn();
    expect(
      await runSender(
        {
          ...active({ platform: "apns", token: "t" }),
          apns: { environment: "production", topic: "x" },
        },
        deps(run),
      ),
    ).toEqual({ code: "PROVIDER_NOT_CONFIGURED", status: "failed" });
    expect(
      await runSender(active({ platform: "fcm", token: "t" }), deps(run)),
    ).toEqual({ code: "PROVIDER_NOT_CONFIGURED", status: "failed" });
    expect(
      await runSender(
        active({
          auth: "b",
          endpoint: "https://p.example/s",
          p256dh: "a",
          platform: "webpush",
        }),
        deps(run),
      ),
    ).toEqual({ code: "PROVIDER_NOT_CONFIGURED", status: "failed" });
  });

  test("actionDeps wires the clock and custom runner", async () => {
    const runAction = vi.fn(() => Promise.resolve({ status: "sent" }));
    const wired = actionDeps({ runAction }, {}, fakeCache());
    expect(wired.now()).toBeGreaterThan(0);
    expect(
      await wired.runCustom("function://host;senders:send", {
        address: "a",
        attempt: 1,
        data: {},
        deliveryId: "d",
        messageId: "m",
        options: { priority: "high" },
        provider: "p",
      }),
    ).toEqual({ status: "sent" });
    expect(
      await wired.runCustom("senders:send", {
        address: "a",
        attempt: 1,
        data: {},
        deliveryId: "d",
        messageId: "m",
        options: { priority: "high" },
        provider: "p",
      }),
    ).toBeNull();
  });
});
