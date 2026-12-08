/// <reference types="vite/client" />
import type { FunctionHandle } from "convex/server";
import { convexTest } from "convex-test";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";

import testSupport, { register } from "../../src/test.js";
import {
  generateP8,
  generateRsa,
  generateSubscription,
  generateVapid,
} from "../../src/testing/fixtures.js";
import {
  type InspectedMount,
  registerForTests,
} from "../../src/testing/register.js";

import { api } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

const ACCESS_TOKEN = "ya29.test-access-token-value";
let keys: {
  p8: string;
  rsa: string;
  vapidPrivate: string;
  vapidPublic: string;
};
let sub: Awaited<ReturnType<typeof generateSubscription>>;

beforeAll(async () => {
  const [p8, rsa, vapid] = await Promise.all([
    generateP8(),
    generateRsa(),
    generateVapid(),
  ]);
  keys = {
    p8: p8.pem,
    rsa: rsa.pem,
    vapidPrivate: vapid.privateKey,
    vapidPublic: vapid.publicKey,
  };
  sub = await generateSubscription();
});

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

/** Recorded provider responses, queued per host. Anything not queued gets a success. */
type Item = Error | Response;
const queues = new Map<string, Item[]>();
const calls: { init: RequestInit; url: URL }[] = [];
function respond(host: string, ...items: Item[]): void {
  queues.set(host, [...(queues.get(host) ?? []), ...items]);
}
function defaultResponse(url: URL): Response {
  if (url.host === "oauth2.googleapis.com")
    return Response.json(
      wire([
        ["access_token", ACCESS_TOKEN],
        ["expires_in", 3600],
      ]),
    );
  if (url.host === "fcm.googleapis.com")
    return Response.json({ name: "projects/demo/messages/1" });
  if (
    url.host === "api.push.apple.com" ||
    url.host === "api.sandbox.push.apple.com"
  )
    return new Response("", { headers: { "apns-id": "apns-1" }, status: 200 });
  if (url.host === "push.example")
    return new Response("", {
      headers: { location: "https://push.example/m/1" },
      status: 201,
    });
  return new Response("", {
    headers: { "x-message-id": "hook-1" },
    status: 200,
  });
}
const hits = (host: string): number =>
  calls.filter((c) => c.url.host === host).length;

function withKeys(): void {
  vi.stubEnv("APNS_KEY_P8", keys.p8);
  vi.stubEnv("APNS_KEY_ID", "KEYID12345");
  vi.stubEnv("APNS_TEAM_ID", "TEAMID1234");
  vi.stubEnv(
    "FCM_SERVICE_ACCOUNT_JSON",
    JSON.stringify(
      wire([
        ["client_email", "svc@demo.example"],
        ["private_key", keys.rsa],
        ["private_key_id", "k1"],
        ["project_id", "demo"],
      ]),
    ),
  );
  vi.stubEnv("VAPID_PUBLIC_KEY", keys.vapidPublic);
  vi.stubEnv("VAPID_PRIVATE_KEY", keys.vapidPrivate);
  vi.stubEnv("VAPID_SUBJECT", "mailto:ops@example.com");
}

let logs: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  queues.clear();
  calls.length = 0;
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(
        args
          .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
          .join(" "),
      );
    });
  }
  vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    calls.push({ init, url });
    const next = queues.get(url.host)?.shift() ?? defaultResponse(url);
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  withKeys();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

let mounts: InspectedMount[] = [];

function setup() {
  const t = convexTest(schema, modules);
  mounts = [
    ...registerForTests(t, "push"),
    ...registerForTests(t, "pushPartner"),
  ];
  return t;
}
type T = ReturnType<typeof setup>;

/**
 * Run scheduled work one simulated second at a time until no timer is left, so retry and
 * expiry times match what a deployment would see. Capped at three simulated hours.
 */
async function drain(t: T, secondsLeft = 3 * 3600): Promise<void> {
  if (secondsLeft === 0) throw new Error("scheduled work did not settle");
  await t.finishInProgressScheduledFunctions();
  if (vi.getTimerCount() === 0) return;
  vi.advanceTimersByTime(1000);
  await drain(t, secondsLeft - 1);
}

function isMutationHandle(h: string): h is FunctionHandle<"mutation"> {
  return h.startsWith("function://");
}
/** The component's own register, callable from inside a running send action (where `api.mutations` does not resolve). */
const registerHandle = "function://push;mutations:register";
if (!isMutationHandle(registerHandle)) throw new Error("bad handle");

function isQueryHandle(
  h: string,
): h is FunctionHandle<"query", { tables: string[] }, string> {
  return h.startsWith("function://");
}
/** Every row of one mount's tables and its scheduled functions, as JSON. */
async function dumpTables(t: T, mount = "push"): Promise<string> {
  const handle = `function://${mount};testing/inspect:dumpTables`;
  const tables = mounts.find((m) => m.mount === mount)?.tables;
  if (!isQueryHandle(handle) || !tables)
    throw new Error(`no inspector for ${mount}`);
  return t.run((ctx) => ctx.runQuery(handle, { tables }));
}
/** The dumps of every mount: both components, their workpools and rate limiters. */
async function dumpAll(t: T): Promise<string> {
  const dumps = await Promise.all(
    mounts.map(async (m) => `${m.mount}: ${await dumpTables(t, m.mount)}`),
  );
  return dumps.join("\n");
}

const apns = (n: number) => ({
  platform: "apns" as const,
  token: n.toString(16).padStart(64, "a"),
});
const fcm = (n: number) => ({
  platform: "fcm" as const,
  token: `fcm-token-${String(n)}`,
});
const web = (n: number) => ({
  auth: sub.auth,
  endpoint: `https://push.example/sub/${String(n)}`,
  p256dh: sub.p256dh,
  platform: "webpush" as const,
});
const hook = (n: number) => ({
  address: `https://hook.example/d/${String(n)}`,
  platform: "custom" as const,
  provider: "webhook",
});

async function registerAll(t: T, subjectRef = "u1") {
  const ios = await t.mutation(api.mutations.registerDevice, {
    address: apns(1),
    appRef: "ios",
    subjectRef,
  });
  const android = await t.mutation(api.mutations.registerDevice, {
    address: fcm(1),
    appRef: "android",
    subjectRef,
  });
  const browser = await t.mutation(api.mutations.registerDevice, {
    address: web(1),
    appRef: "web",
    subjectRef,
  });
  const desktop = await t.mutation(api.mutations.registerDevice, {
    address: hook(1),
    appRef: "desktop",
    subjectRef,
  });
  return {
    android: android.deviceId,
    browser: browser.deviceId,
    desktop: desktop.deviceId,
    ios: ios.deviceId,
  };
}

async function statusOf(t: T, messageId: string) {
  const s = await t.query(api.queries.status, { messageId });
  if (!s) throw new Error("no status");
  return s;
}

async function firstDelivery(t: T, messageId: string) {
  const { deliveries } = await statusOf(t, messageId);
  return deliveries[0];
}

async function firstDevice(t: T, subjectRef: string) {
  const [device] = await t.query(api.queries.listDevices, { subjectRef });
  return device;
}

/**
 * Run `step` for 0, 1, … count - 1, each after the one before finishes.
 * @param count - The number of steps.
 * @param step - The step.
 */
async function inSequence(
  count: number,
  step: (index: number) => Promise<unknown>,
): Promise<void> {
  for (const index of Array.from({ length: count }, (_, at) => at))
    await step(index);
}

test("published test support exposes registration assets", () => {
  expect(Object.keys(testSupport)).toEqual(["register", "schema", "modules"]);
  expect(testSupport.register).toBe(register);
  expect(testSupport.schema).toBeDefined();
  expect(testSupport.modules).toBeDefined();
});

describe("device registry", () => {
  test("dedupes by address, reassigns to a new subject, and never returns addresses", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      locale: "fr-FR",
      subjectRef: "u1",
    });
    expect(first.created).toBe(true);
    const again = await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u1",
    });
    expect(again).toEqual({ created: false, deviceId: first.deviceId });
    const moved = await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u2",
    });
    expect(moved.deviceId).toBe(first.deviceId);
    expect(
      await t.query(api.queries.listDevices, { subjectRef: "u1" }),
    ).toEqual([]);
    const listed = await t.query(api.queries.listDevices, { subjectRef: "u2" });
    expect(listed).toEqual([
      expect.objectContaining({
        appRef: "ios",
        deviceId: first.deviceId,
        locale: "fr-FR",
        platform: "apns",
        status: "active",
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(apns(1).token);
  });

  test("a rotated token with a known installRef replaces its row", async () => {
    const t = setup();
    const a = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      installRef: "install-1",
      subjectRef: "u1",
    });
    const b = await t.mutation(api.mutations.registerDevice, {
      address: fcm(2),
      appRef: "android",
      installRef: "install-1",
      subjectRef: "u1",
    });
    expect(b).toEqual({ created: false, deviceId: a.deviceId });
    expect(
      await t.query(api.queries.listDevices, { subjectRef: "u1" }),
    ).toHaveLength(1);
    const c = await t.mutation(api.mutations.registerDevice, {
      address: fcm(3),
      appRef: "android",
      subjectRef: "u1",
    });
    expect(c.created).toBe(true);
    const otherApp = await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      installRef: "install-1",
      subjectRef: "u1",
    });
    expect(otherApp.created).toBe(true);
    const rotatedWeb = await t.mutation(api.mutations.registerDevice, {
      address: web(2),
      appRef: "web",
      installRef: "install-1",
      subjectRef: "u1",
    });
    expect(rotatedWeb).toEqual({ created: false, deviceId: otherApp.deviceId });
  });

  test("a changed installRef or locale updates the row", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      locale: "en",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      installRef: "i-2",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      locale: "de",
      subjectRef: "u1",
    });
    expect(await firstDevice(t, "u1")).toMatchObject({
      installRef: "i-2",
      locale: "de",
    });
  });

  test("lastSeenAt is refreshed on every registration", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      subjectRef: "u1",
    });
    const [before] = await t.query(api.queries.listDevices, {
      subjectRef: "u1",
    });
    vi.advanceTimersByTime(60_000);
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      subjectRef: "u1",
    });
    const [after] = await t.query(api.queries.listDevices, {
      subjectRef: "u1",
    });
    expect(after?.deviceId).toBe(deviceId);
    expect(after?.lastSeenAt).toBe((before?.lastSeenAt ?? 0) + 60_000);
  });

  test("disabled stays disabled for the same subject, resets on reassignment; status filter", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    expect(
      await t.mutation(api.mutations.setDeviceStatus, {
        deviceId,
        status: "disabled",
        subjectRef: "other",
      }),
    ).toEqual({ updated: false });
    expect(
      await t.mutation(api.mutations.setDeviceStatus, {
        deviceId,
        status: "disabled",
      }),
    ).toEqual({ updated: true });
    expect(
      await t.mutation(api.mutations.setDeviceStatus, {
        deviceId: "bogus",
        status: "active",
      }),
    ).toEqual({ updated: false });
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    expect(
      await t.query(api.queries.listDevices, {
        status: "disabled",
        subjectRef: "u1",
      }),
    ).toHaveLength(1);
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u9",
    });
    expect(
      await t.query(api.queries.listDevices, {
        status: "active",
        subjectRef: "u9",
      }),
    ).toHaveLength(1);
  });

  test("unregister by id or address, with an owner check", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      subjectRef: "u1",
    });
    expect(
      await t.mutation(api.mutations.unregisterDevice, {
        subjectRef: "u2",
        target: { deviceId },
      }),
    ).toEqual({ removed: false });
    expect(
      await t.mutation(api.mutations.unregisterDevice, {
        target: { deviceId },
      }),
    ).toEqual({ removed: true });
    expect(
      await t.mutation(api.mutations.unregisterDevice, {
        subjectRef: "u1",
        target: { address: web(1) },
      }),
    ).toEqual({ removed: true });
    expect(
      await t.mutation(api.mutations.unregisterDevice, {
        target: { address: web(1) },
      }),
    ).toEqual({ removed: false });
    expect(
      await t.mutation(api.mutations.unregisterDevice, {
        target: { deviceId: "not-an-id" },
      }),
    ).toEqual({ removed: false });
    await expect(t.mutation(api.mutations.unregisterRaw, {})).rejects.toThrow(
      /exactly one/,
    );
    await expect(
      t.mutation(api.mutations.unregisterRaw, {
        address: fcm(1),
        deviceId: "x",
      }),
    ).rejects.toThrow(/exactly one/);
  });

  test("refuses unknown apps, mismatched platforms and malformed addresses", async () => {
    const t = setup();
    const reg = (
      appRef: string,
      address: Parameters<
        typeof t.mutation<typeof api.mutations.registerDevice>
      >[1]["address"],
      extra = {},
    ) =>
      t.mutation(api.mutations.registerDevice, {
        address,
        appRef,
        subjectRef: "u1",
        ...extra,
      });
    await expect(reg("watch", apns(1))).rejects.toThrow(
      /UNKNOWN_APP|not configured/,
    );
    for (const appRef of [
      "toString",
      "constructor",
      "__proto__",
      "hasOwnProperty",
    ]) {
      await expect(reg(appRef, apns(1))).rejects.toThrow(
        /UNKNOWN_APP|not configured/,
      );
    }
    await expect(reg("ios", fcm(1))).rejects.toThrow(/does not fit/);
    await expect(
      reg("desktop", { address: "x", platform: "custom", provider: "other" }),
    ).rejects.toThrow(/does not fit/);
    await expect(
      reg("android", { platform: "fcm", token: "has space" }),
    ).rejects.toThrow(/without whitespace/);
    await expect(
      reg("web", { ...web(1), endpoint: "http://push.example/x" }),
    ).rejects.toThrow(/https URL/);
    await expect(
      reg("web", { ...web(1), endpoint: "not a url" }),
    ).rejects.toThrow(/whitespace|https/);
    await expect(
      reg("web", { ...web(1), endpoint: "https://%zz" }),
    ).rejects.toThrow(/https URL/);
    await expect(reg("web", { ...web(1), auth: "AAAA" })).rejects.toThrow(
      /16-byte/,
    );
    await expect(
      reg("web", { ...web(1), auth: `${"A".repeat(20)}==` }),
    ).rejects.toThrow(/16-byte/);
    await expect(reg("desktop", { ...hook(1), address: "" })).rejects.toThrow(
      /address must be/,
    );
    await expect(
      reg("android", fcm(1), { locale: "x".repeat(65) }),
    ).rejects.toThrow(/locale/);
    await expect(reg("android", fcm(1), { installRef: "" })).rejects.toThrow(
      /installRef/,
    );
    await expect(
      t.mutation(api.mutations.registerDevice, {
        address: fcm(1),
        appRef: "android",
        subjectRef: "",
      }),
    ).rejects.toThrow(/subjectRef/);
    await expect(
      t.mutation(api.mutations.registerRaw, {
        address: fcm(1),
        appRef: "x".repeat(300),
        subjectRef: "u1",
      }),
    ).rejects.toThrow(/appRef/);
    await expect(
      t.query(api.queries.listDevices, { limit: 0, subjectRef: "u1" }),
    ).rejects.toThrow(/limit/);
  });

  test("two mounts are isolated", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    expect(
      await t.query(api.queries.listDevices, {
        partner: true,
        subjectRef: "u1",
      }),
    ).toEqual([]);
    const partnerDevice = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      partner: true,
      subjectRef: "u1",
    });
    expect(partnerDevice.created).toBe(true);
    const sent = await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "Hi",
    });
    expect(sent.deliveries).toBe(1);
    expect(
      await t.query(api.queries.status, { messageId: sent.messageId }),
    ).toBeNull();
    expect(
      await t.query(api.queries.status, {
        messageId: sent.messageId,
        partner: true,
      }),
    ).not.toBeNull();
  });
});

describe("sending through the built-in providers and a custom provider", () => {
  test("fans out to APNs, FCM, Web Push and the custom provider; all end sent", async () => {
    const t = setup();
    const devices = await registerAll(t);
    const sent = await t.mutation(api.mutations.send, {
      body: "Your ticket has an answer",
      collapseKey: "ticket:42",
      data: { ticketRef: "42" },
      overrides: {
        apns: { threadId: "42" },
        fcm: { channelId: "support" },
        webpush: { icon: "/icon.png" },
      },
      subjectRef: "u1",
      title: "Support replied",
      ttlSeconds: 3600,
    });
    expect(sent).toMatchObject({ deduplicated: false, deliveries: 4 });
    await drain(t);
    const status = await statusOf(t, sent.messageId);
    expect(
      status.deliveries.map((d) => [d.platform, d.status, d.attempts]),
    ).toEqual(
      expect.arrayContaining([
        ["apns", "sent", 1],
        ["fcm", "sent", 1],
        ["webpush", "sent", 1],
        ["custom", "sent", 1],
      ]),
    );
    expect(
      status.deliveries.find((d) => d.deviceId === devices.ios)
        ?.providerMessageId,
    ).toBe("apns-1");
    expect(status.scrubbedAt).toBeDefined();
    const apnsCall = calls.find((c) => c.url.host === "api.push.apple.com");
    expect(apnsCall?.url.pathname).toBe(`/3/device/${apns(1).token}`);
    expect(new Headers(apnsCall?.init.headers).get("apns-collapse-id")).toBe(
      "ticket:42",
    );
    expect(hits("oauth2.googleapis.com")).toBe(1);
    const events = await t.query(api.queries.hookEvents, {});
    expect(events).toHaveLength(4);
    expect(
      events.every(
        (e) => e.status === "sent" && e.messageId === sent.messageId,
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(
      /Support replied|ticketRef|answer/,
    );
    const summary = await t.query(api.queries.listBySubject, {
      subjectRef: "u1",
    });
    expect(summary).toEqual([
      expect.objectContaining({
        failed: 0,
        invalid: 0,
        messageId: sent.messageId,
        queued: 0,
        sent: 4,
      }),
    ]);
  });

  test("the idempotency key returns the first message", async () => {
    const t = setup();
    await registerAll(t);
    const a = await t.mutation(api.mutations.send, {
      idempotencyKey: "reply:1",
      subjectRef: "u1",
      title: "Hi",
    });
    const b = await t.mutation(api.mutations.send, {
      idempotencyKey: "reply:1",
      subjectRef: "u1",
      title: "Hi",
    });
    expect(b).toEqual({
      deduplicated: true,
      deliveries: 4,
      messageId: a.messageId,
    });
  });

  test("named devices: only active ones, unknown ids ignored", async () => {
    const t = setup();
    const d = await registerAll(t);
    await t.mutation(api.mutations.setDeviceStatus, {
      deviceId: d.android,
      status: "disabled",
    });
    const sent = await t.mutation(api.mutations.send, {
      deviceIds: [d.ios, d.android, d.ios, "nope"],
      title: "Hi",
    });
    expect(sent.deliveries).toBe(1);
    await expect(
      t.mutation(api.mutations.send, { deviceIds: [], title: "Hi" }),
    ).rejects.toThrow(/deviceIds/);
  });

  test("a subject with no device gets zero deliveries", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.send, {
        subjectRef: "nobody",
        title: "Hi",
      }),
    ).toMatchObject({ deliveries: 0 });
  });

  test("a silent push is background on APNs, data-only on FCM, refused on Web Push", async () => {
    const t = setup();
    await registerAll(t);
    const sent = await t.mutation(api.mutations.send, {
      data: { sync: true },
      subjectRef: "u1",
    });
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    const byPlatform = Object.fromEntries(
      deliveries.map((d) => [d.platform, d]),
    );
    expect(byPlatform.webpush).toMatchObject({
      attempts: 0,
      errorCode: "SILENT_NOT_SUPPORTED",
      status: "failed",
    });
    expect(byPlatform.apns?.status).toBe("sent");
    const apnsCall = calls.find((c) => c.url.host === "api.push.apple.com");
    expect(new Headers(apnsCall?.init.headers).get("apns-push-type")).toBe(
      "background",
    );
    const fcmBody = JSON.parse(
      String(calls.find((c) => c.url.host === "fcm.googleapis.com")?.init.body),
    );
    expect(fcmBody.message.notification).toBeUndefined();
    expect(fcmBody.message.data).toEqual({ sync: "true" });
  });

  test("a provider without keys fails its deliveries with PROVIDER_NOT_CONFIGURED", async () => {
    const t = setup();
    vi.unstubAllEnvs();
    await registerAll(t);
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    const codes = deliveries.map((d) => [d.platform, d.status, d.errorCode]);
    expect(codes).toEqual(
      expect.arrayContaining([
        ["apns", "failed", "PROVIDER_NOT_CONFIGURED"],
        ["fcm", "failed", "PROVIDER_NOT_CONFIGURED"],
        ["webpush", "failed", "PROVIDER_NOT_CONFIGURED"],
        ["custom", "sent", undefined],
      ]),
    );
    expect(await t.query(api.queries.hookEvents, {})).toHaveLength(4);
  });

  test("keys removed after enqueue, or malformed, fail at send time", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    vi.stubEnv("FCM_SERVICE_ACCOUNT_JSON", "{not json");
    vi.stubEnv("APNS_KEY_P8", "not a key");
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    const codes = deliveries.map((d) => d.errorCode).sort();
    expect(codes).toEqual(["CREDENTIALS_INVALID", "CREDENTIALS_INVALID"]);
  });

  test("a device whose appRef the client does not know fails with APP_NOT_CONFIGURED", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerRaw, {
      address: fcm(1),
      appRef: "legacy",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerRaw, {
      address: { address: "x", platform: "custom", provider: "other" },
      appRef: "desktop",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    expect(deliveries.map((d) => d.errorCode)).toEqual([
      "APP_NOT_CONFIGURED",
      "APP_NOT_CONFIGURED",
    ]);
  });

  test("a custom app whose provider has no sender fails with PROVIDER_NOT_CONFIGURED", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      partner: true,
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "Hi",
    });
    const status = await t.query(api.queries.status, {
      messageId: sent.messageId,
      partner: true,
    });
    expect(status?.deliveries[0]).toMatchObject({
      errorCode: "PROVIDER_NOT_CONFIGURED",
      provider: "webhook",
      status: "failed",
    });
  });

  test("sendBatch enqueues several messages in one transaction", async () => {
    const t = setup();
    await registerAll(t, "u1");
    await registerAll(t, "u2");
    const results = await t.mutation(api.mutations.sendBatch, {
      subjectRefs: ["u1", "u2"],
      title: "Hi",
    });
    expect(results.map((r) => r.deliveries)).toEqual([0, 4]);
    await expect(
      t.mutation(api.mutations.sendBatch, {
        subjectRefs: Array.from(
          { length: 101 },
          (_, index) => `s${String(index)}`,
        ),
        title: "Hi",
      }),
    ).rejects.toThrow(/at most 100/);
  });

  test("a subject fans out to its first 100 devices; sendBatch refuses more than 100 deliveries", async () => {
    const t = setup();
    await inSequence(101, (index) =>
      t.mutation(api.mutations.registerDevice, {
        address: fcm(index),
        appRef: "android",
        subjectRef: "big",
      }),
    );
    const twice = ["big", "big"];
    const deduped = await t.mutation(api.mutations.sendBatch, {
      idempotencyKey: "once",
      subjectRefs: twice,
      title: "Hi",
    });
    expect(deduped.map((r) => [r.deliveries, r.deduplicated])).toEqual([
      [100, false],
      [100, true],
    ]);
    expect(logs.join("\n")).toContain("message.device_cap");
    await expect(
      t.mutation(api.mutations.sendBatch, { subjectRefs: twice, title: "Hi" }),
    ).rejects.toThrow(/more than 100 deliveries/);
  }, 30_000);

  test("sendBatch refuses the message that would pass 100 deliveries before writing it", async () => {
    const t = setup();
    await inSequence(100, (index) =>
      t.mutation(api.mutations.registerDevice, {
        address: fcm(index),
        appRef: "android",
        subjectRef: "big",
      }),
    );
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1000),
      appRef: "android",
      subjectRef: "one",
    });
    logs = [];
    await expect(
      t.mutation(api.mutations.sendBatch, {
        subjectRefs: ["big", "one"],
        title: "Hi",
      }),
    ).rejects.toThrow(/more than 100 deliveries/);
    // On a real backend writing the extra message's deliveries first ran out of system operations.
    expect(
      logs.filter((line) => line.includes("message.enqueued")),
    ).toHaveLength(1);
    expect(
      await t.query(api.queries.listBySubject, { subjectRef: "big" }),
    ).toEqual([]);
  }, 30_000);

  test("listBySubject is newest first with a limit", async () => {
    const t = setup();
    const first = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "1",
    });
    const second = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "2",
    });
    const list = await t.query(api.queries.listBySubject, {
      limit: 1,
      subjectRef: "u1",
    });
    expect(list.map((m) => m.messageId)).toEqual([second.messageId]);
    expect(first.messageId).not.toBe(second.messageId);
    await expect(
      t.query(api.queries.listBySubject, { limit: 101, subjectRef: "u1" }),
    ).rejects.toThrow(/limit/);
    expect(await t.query(api.queries.status, { messageId: "nope" })).toBeNull();
  });
});

describe("validation at enqueue", () => {
  test("rawJson must be a JSON object and the size check runs after it is merged", async () => {
    const t = setup();
    await registerAll(t);
    await expect(
      t.mutation(api.mutations.send, {
        overrides: { apns: { rawJson: "{bad" } },
        subjectRef: "u1",
        title: "Hi",
      }),
    ).rejects.toThrow(/INVALID_RAW_JSON|rawJson/);
    await expect(
      t.mutation(api.mutations.send, {
        overrides: { fcm: { rawJson: "[1]" } },
        subjectRef: "u1",
        title: "Hi",
      }),
    ).rejects.toThrow(/rawJson/);
    await expect(
      t.mutation(api.mutations.send, {
        overrides: { webpush: { rawJson: "3" } },
        subjectRef: "u1",
        title: "Hi",
      }),
    ).rejects.toThrow(/rawJson/);
    const pad = JSON.stringify({ pad: "x".repeat(4070) });
    await expect(
      t.mutation(api.mutations.send, {
        overrides: { apns: { rawJson: pad } },
        subjectRef: "u1",
        title: "Hi",
      }),
    ).rejects.toThrow(/apns payload is \d+ bytes, over its 4096-byte limit/);
    expect(
      await t.query(api.queries.listBySubject, { subjectRef: "u1" }),
    ).toEqual([]);
    const ok = await t.mutation(api.mutations.send, {
      overrides: { apns: { rawJson: '{"aps":{"relevance-score":0.8}}' } },
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(
      JSON.parse(
        String(
          calls.find((c) => c.url.host === "api.push.apple.com")?.init.body,
        ),
      ).aps["relevance-score"],
    ).toBe(0.8);
    expect(ok.deliveries).toBe(4);
  });

  test("refuses bad fields with coded errors", async () => {
    const t = setup();
    const send = (args: Record<string, unknown>) =>
      t.mutation(api.mutations.send, {
        subjectRef: "u1",
        title: "Hi",
        ...args,
      });
    await expect(send({ subjectRef: "" })).rejects.toThrow(/subjectRef/);
    await expect(send({ subjectRef: undefined })).rejects.toThrow(/subjectRef/);
    await expect(send({ title: "x".repeat(1025) })).rejects.toThrow(/title/);
    await expect(send({ data: { aps: "x" } })).rejects.toThrow(/reserved/);
    await expect(send({ data: { "google.x": "x" } })).rejects.toThrow(
      /reserved/,
    );
    await expect(
      send({ data: { n: Number.POSITIVE_INFINITY } }),
    ).rejects.toThrow(/finite/);
    await expect(send({ data: { s: "x".repeat(1025) } })).rejects.toThrow(
      /at most/,
    );
    await expect(send({ data: { ["k".repeat(257)]: 1 } })).rejects.toThrow(
      /data keys/,
    );
    await expect(
      send({
        data: Object.fromEntries(
          Array.from({ length: 101 }, (_, index) => [
            `k${String(index)}`,
            index,
          ]),
        ),
      }),
    ).rejects.toThrow(/at most 100 keys/);
    for (const key of ["$x", "é", "a\u0001b"]) {
      await expect(
        t.mutation(api.mutations.sendWithDataKey, { key, subjectRef: "u1" }),
      ).rejects.toThrow(/INVALID_DATA/);
    }
    await expect(
      t.mutation(api.mutations.sendWithDataKey, {
        batch: true,
        key: "$x",
        subjectRef: "u1",
      }),
    ).rejects.toThrow(/INVALID_DATA/);
    expect(
      await t.mutation(api.mutations.sendWithDataKey, {
        key: "_x",
        subjectRef: "u1",
      }),
    ).toBe(1);
    await expect(send({ collapseKey: "x".repeat(65) })).rejects.toThrow(
      /collapseKey/,
    );
    await expect(send({ collapseKey: "" })).rejects.toThrow(/collapseKey/);
    await expect(send({ ttlSeconds: -1 })).rejects.toThrow(/ttlSeconds/);
    await expect(send({ ttlSeconds: 2_419_201 })).rejects.toThrow(/ttlSeconds/);
    await expect(send({ badge: 1.5 })).rejects.toThrow(/badge/);
    await expect(send({ idempotencyKey: "" })).rejects.toThrow(
      /idempotencyKey/,
    );
    await expect(
      send({
        deviceIds: Array.from({ length: 101 }, (_, index) => String(index)),
      }),
    ).rejects.toThrow(/deviceIds/);
    const raw = {
      appRef: "android",
      handle: "function://;example:webhookSender",
      maxAttempts: 5,
      maxParallelism: 10,
      provider: "p",
      subjectRef: "u1",
      title: "Hi",
    };
    await expect(
      t.mutation(api.mutations.sendRaw, { ...raw, maxAttempts: 0 }),
    ).rejects.toThrow(/maxAttempts/);
    await expect(
      t.mutation(api.mutations.sendRaw, { ...raw, maxParallelism: 101 }),
    ).rejects.toThrow(/maxParallelism/);
    await expect(
      t.mutation(api.mutations.sendRaw, { ...raw, appRef: "" }),
    ).rejects.toThrow(/appRef/);
    await expect(
      t.mutation(api.mutations.sendRaw, { ...raw, provider: "" }),
    ).rejects.toThrow(/provider/);
    await expect(
      t.mutation(api.mutations.sendRaw, {
        ...raw,
        handle: "example:webhookSender",
      }),
    ).rejects.toThrow(/needs a function handle/);
    await expect(
      t.mutation(api.mutations.sendRaw, {
        ...raw,
        onDeliveryHandle: "example:onDelivery",
      }),
    ).rejects.toThrow(/onDeliveryHandle/);
    expect(await t.mutation(api.mutations.sendRaw, raw)).toMatchObject({
      deliveries: 0,
    });
  });
});

describe("retries, expiry and dead devices", () => {
  test("retry until the attempt limit, then failed with the last code; the hook runs once", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    respond(
      "hook.example",
      new Response("", { status: 503 }),
      new Response("", { status: 503 }),
      new Response("", { status: 503 }),
    );
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      attempts: 3,
      errorCode: "503",
      httpStatus: 503,
      status: "failed",
    });
    expect(hits("hook.example")).toBe(3);
    expect(await t.query(api.queries.hookEvents, {})).toEqual([
      expect.objectContaining({ errorCode: "503", status: "failed" }),
    ]);
  });

  test("a throttle then success ends sent on the second attempt after a one-minute backoff", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    respond(
      "hook.example",
      new Response("", { status: 429 }),
      new Response("", { status: 202 }),
    );
    const start = Date.now();
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await inSequence(30, async () => {
      await t.finishInProgressScheduledFunctions();
      vi.advanceTimersByTime(1000);
    });
    const mid = await firstDelivery(t, sent.messageId);
    expect(mid).toMatchObject({
      attempts: 1,
      errorCode: "429",
      status: "queued",
    });
    expect((mid?.nextAttemptAt ?? 0) - start).toBeGreaterThanOrEqual(60_000);
    await drain(t);
    const done = await firstDelivery(t, sent.messageId);
    expect(done).toMatchObject({
      attempts: 2,
      httpStatus: 202,
      status: "sent",
    });
    expect(done).not.toHaveProperty("providerMessageId");
  });

  test("a retry that would land after the message expires ends as TTL_EXPIRED", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    respond(
      "hook.example",
      new Response("", { status: 503 }),
      new Response("", { status: 503 }),
    );
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
      ttlSeconds: 90,
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      attempts: 2,
      errorCode: "TTL_EXPIRED",
      status: "failed",
    });
  });

  test("a message whose window passed before its first attempt is never sent", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
      ttlSeconds: 0,
    });
    vi.advanceTimersByTime(60_000);
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      errorCode: "TTL_EXPIRED",
      status: "failed",
    });
    expect(hits("hook.example")).toBe(0);
  });

  test("a custom sender that throws counts as a retry", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    respond(
      "hook.example",
      new TypeError("connection reset"),
      new TypeError("connection reset"),
      new TypeError("connection reset"),
    );
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      attempts: 3,
      errorCode: "SENDER_ERROR",
      status: "failed",
    });
  });

  test("custom sender results: invalid marks the device invalid; failed is final; next registration restores", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    respond("hook.example", new Response("", { status: 410 }));
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      attempts: 1,
      errorCode: "GONE",
      status: "invalid",
    });
    expect(
      await t.query(api.queries.listDevices, { subjectRef: "u1" }),
    ).toEqual([
      expect.objectContaining({
        deviceId,
        invalidCode: "GONE",
        status: "invalid",
      }),
    ]);
    const { deliveries } = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Again",
    });
    expect(deliveries).toBe(0);
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    const [restored] = await t.query(api.queries.listDevices, {
      subjectRef: "u1",
    });
    expect(restored?.status).toBe("active");
    expect(restored).not.toHaveProperty("invalidCode");
    respond("hook.example", new Response("", { status: 400 }));
    const failed = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, failed.messageId)).toMatchObject({
      attempts: 1,
      errorCode: "400",
      status: "failed",
    });
  });

  test("APNs 410 marks the device invalid unless it registered again after Apple's timestamp", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u1",
    });
    respond(
      "api.push.apple.com",
      Response.json(
        { reason: "Unregistered", timestamp: Date.now() - 86_400_000 },
        { status: 410 },
      ),
    );
    const kept = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, kept.messageId)).toMatchObject({
      errorCode: "Unregistered",
      status: "invalid",
    });
    expect(await firstDevice(t, "u1")).toMatchObject({
      deviceId,
      status: "active",
    });
    respond(
      "api.push.apple.com",
      Response.json(
        { reason: "Unregistered", timestamp: Date.now() },
        { status: 410 },
      ),
    );
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "Hi" });
    await drain(t);
    expect(await firstDevice(t, "u1")).toMatchObject({
      invalidCode: "Unregistered",
      status: "invalid",
    });
  });

  test("FCM UNREGISTERED and Web Push 410 invalidate; FCM 503 honours Retry-After", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      subjectRef: "u1",
    });
    respond(
      "fcm.googleapis.com",
      Response.json(
        { error: { status: "UNAVAILABLE" } },
        { headers: { "retry-after": "10" }, status: 503 },
      ),
    );
    respond(
      "fcm.googleapis.com",
      Response.json(
        {
          error: {
            details: [{ errorCode: "UNREGISTERED" }],
            status: "NOT_FOUND",
          },
        },
        { status: 404 },
      ),
    );
    respond("push.example", new Response("", { status: 410 }));
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    const byPlatform = Object.fromEntries(
      deliveries.map((d) => [d.platform, d]),
    );
    expect(byPlatform.fcm).toMatchObject({
      attempts: 2,
      errorCode: "UNREGISTERED",
      status: "invalid",
    });
    expect(byPlatform.webpush).toMatchObject({
      errorCode: "GONE",
      status: "invalid",
    });
    const { length } = await t.query(api.queries.listDevices, {
      status: "invalid",
      subjectRef: "u1",
    });
    expect(length).toBe(2);
  });

  test("a dead-token answer for a token the app has since rotated leaves the new token active", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      installRef: "install-1",
      subjectRef: "u1",
    });
    const recorded = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
      if (new URL(input).host !== "fcm.googleapis.com")
        return recorded(input, init);
      // The app rotates its token while the send to the old one is in flight.
      await t.run((ctx) =>
        ctx.runMutation(registerHandle, {
          address: fcm(2),
          appRef: "android",
          installRef: "install-1",
          subjectRef: "u1",
        }),
      );
      return Response.json(
        {
          error: {
            details: [{ errorCode: "UNREGISTERED" }],
            status: "NOT_FOUND",
          },
        },
        { status: 404 },
      );
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      errorCode: "UNREGISTERED",
      status: "invalid",
    });
    expect(
      await t.query(api.queries.listDevices, { subjectRef: "u1" }),
    ).toEqual([expect.objectContaining({ deviceId, status: "active" })]);
  });

  test("a burst of BadDeviceToken or DeviceTokenNotForTopic for one APNs app pauses that app instead of killing every device", async () => {
    /** The limiter opens a fixed window at a random offset; pin it so the window spans the whole test. */
    vi.spyOn(Math, "random").mockReturnValue(0);
    const t = setup();
    await inSequence(21, async (index) => {
      await t.mutation(api.mutations.registerDevice, {
        address: apns(index),
        appRef: "ios",
        subjectRef: `u${String(index)}`,
      });
      respond(
        "api.push.apple.com",
        Response.json(
          {
            reason:
              index % 2 === 0 ? "BadDeviceToken" : "DeviceTokenNotForTopic",
          },
          { status: 400 },
        ),
      );
    });
    await inSequence(21, (index) =>
      t.mutation(api.mutations.send, {
        subjectRef: `u${String(index)}`,
        title: "Hi",
      }),
    );
    await drain(t);
    const all = await Promise.all(
      Array.from({ length: 21 }, (_, index) =>
        t.query(api.queries.listDevices, { subjectRef: `u${String(index)}` }),
      ),
    );
    const statuses = all.flat().map((d) => d.status);
    expect(statuses.filter((s) => s === "invalid")).toHaveLength(20);
    expect(statuses.filter((s) => s === "active")).toHaveLength(1);
    const next = await t.mutation(api.mutations.send, {
      subjectRef: "u20",
      title: "Hi",
    });
    const status = await statusOf(t, next.messageId);
    expect(status.deliveries[0]).toMatchObject({
      errorCode: "APP_PAUSED",
      status: "failed",
    });
    expect(logs.join("\n")).toContain("app.paused");
  });

  test("a device that moves to another subject after enqueue is not sent the first subject's message", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "For u1 only",
    });
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u2",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      errorCode: "DEVICE_REASSIGNED",
      status: "failed",
    });
    expect(hits("fcm.googleapis.com")).toBe(0);
  });

  test("a device disabled after enqueue is skipped; a device removed after enqueue is gone", async () => {
    const t = setup();
    const a = await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    const b = await t.mutation(api.mutations.registerDevice, {
      address: web(1),
      appRef: "web",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    await t.mutation(api.mutations.setDeviceStatus, {
      deviceId: a.deviceId,
      status: "disabled",
    });
    await t.mutation(api.mutations.unregisterDevice, {
      target: { deviceId: b.deviceId },
    });
    await drain(t);
    const { deliveries } = await statusOf(t, sent.messageId);
    const codes = deliveries.map((d) => d.errorCode).sort();
    expect(codes).toEqual(["DEVICE_DISABLED", "DEVICE_GONE"]);
  });

  test("the per-device fuse delays sends to one device past 60 a minute", async () => {
    const t = setup();
    const { deviceId } = await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    let last = "";
    await inSequence(61, async (index) => {
      const { messageId } = await t.mutation(api.mutations.send, {
        deviceIds: [deviceId],
        title: String(index),
      });
      last = messageId;
    });
    const delayed = await firstDelivery(t, last);
    expect(delayed?.nextAttemptAt).toBeGreaterThan(Date.now());
  });

  test("a send the fuse would delay past the message's expiry fails at once with TTL_EXPIRED", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    const results = await t.mutation(api.mutations.sendBatch, {
      subjectRefs: Array.from({ length: 91 }, () => "u1"),
      title: "Hi",
      ttlSeconds: 0,
    });
    const deliveries = await Promise.all(
      results.map(async (r) => await firstDelivery(t, r.messageId)),
    );
    expect(
      deliveries.slice(0, 89).every((d) => d?.errorCode === undefined),
    ).toBe(true);
    expect(
      deliveries.slice(89).map((d) => [d?.errorCode, d?.nextAttemptAt]),
    ).toEqual([
      ["TTL_EXPIRED", undefined],
      ["TTL_EXPIRED", undefined],
    ]);
  });

  test("a send that fails TTL_EXPIRED does not use up the device's send capacity", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    // 89 of these are queued (60 now, 29 within the 30 s window of ttlSeconds 0); 2 fail TTL_EXPIRED.
    await t.mutation(api.mutations.sendBatch, {
      subjectRefs: Array.from({ length: 91 }, () => "u1"),
      title: "a",
      ttlSeconds: 0,
    });
    const more = await t.mutation(api.mutations.sendBatch, {
      subjectRefs: Array.from({ length: 100 }, () => "u1"),
      title: "b",
      ttlSeconds: 0,
    });
    const codes = await Promise.all(
      more.map(async (r) => {
        const delivery = await firstDelivery(t, r.messageId);
        return delivery?.errorCode;
      }),
    );
    const expired = codes.filter((code) => code === "TTL_EXPIRED").length;
    expect(expired).toBeGreaterThanOrEqual(98);
    // Queued sends alone hold capacity (one per second past the first 60), so
    // the next send waits about 30 s, not 30 s more for every expired one.
    const queued = 89 + 100 - expired;
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "c",
    });
    const delivery = await firstDelivery(t, sent.messageId);
    expect(delivery?.status).toBe("queued");
    expect((delivery?.nextAttemptAt ?? 0) - Date.now()).toBeGreaterThan(
      (queued - 60) * 1000,
    );
    expect((delivery?.nextAttemptAt ?? 0) - Date.now()).toBeLessThanOrEqual(
      (queued - 59) * 1000,
    );
  });
});

describe("extension points", () => {
  test("a hook that throws leaves the delivery record in place", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(1),
      appRef: "desktop",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      failingHook: true,
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    expect(await firstDelivery(t, sent.messageId)).toMatchObject({
      attempts: 1,
      status: "sent",
    });
  });

  test("the custom sender receives the contract arguments and an idempotency key", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: hook(7),
      appRef: "desktop",
      subjectRef: "u1",
    });
    const sent = await t.mutation(api.mutations.send, {
      body: "There",
      data: { k: 1 },
      subjectRef: "u1",
      title: "Hi",
    });
    await drain(t);
    const call = calls.find((c) => c.url.host === "hook.example");
    expect(call?.url.pathname).toBe("/d/7");
    expect(JSON.parse(String(call?.init.body))).toEqual({
      body: "There",
      data: { k: 1 },
      title: "Hi",
    });
    const status = await statusOf(t, sent.messageId);
    expect(new Headers(call?.init.headers).get("idempotency-key")).toBe(
      status.deliveries[0]?.deliveryId,
    );
    expect(status.deliveries[0]?.providerMessageId).toBe("hook-1");
  });
});

describe("cancel, scrub and prune", () => {
  test("cancel ends queued deliveries as CANCELLED and the queued job then does nothing", async () => {
    const t = setup();
    await registerAll(t);
    const sent = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "Hi",
    });
    expect(
      await t.mutation(api.mutations.cancel, { messageId: sent.messageId }),
    ).toEqual({ cancelled: 4 });
    expect(
      await t.mutation(api.mutations.cancel, { messageId: sent.messageId }),
    ).toEqual({ cancelled: 0 });
    expect(
      await t.mutation(api.mutations.cancel, { messageId: "nope" }),
    ).toEqual({ cancelled: 0 });
    await drain(t);
    expect(calls).toHaveLength(0);
    const status = await statusOf(t, sent.messageId);
    expect(
      status.deliveries.every(
        (d) => d.status === "failed" && d.errorCode === "CANCELLED",
      ),
    ).toBe(true);
    expect(status.scrubbedAt).toBeDefined();
    expect(await t.query(api.queries.hookEvents, {})).toHaveLength(4);
  });

  test("content is kept when scrubbing is off, erased when on", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      partner: true,
      subjectRef: "u1",
    });
    const kept = await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "Keep me",
    });
    expect(await dumpTables(t, "pushPartner")).toContain("Keep me");
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.send, {
      body: "secret body",
      data: { secretData: "x" },
      subjectRef: "u1",
      title: "Erase me",
    });
    await drain(t);
    const dump = await dumpTables(t);
    expect(dump).not.toMatch(/Erase me|secret body|secretData/);
    expect(kept.deliveries).toBe(1);
  });

  test("prune deletes old expired messages, deliveries, long-invalid devices and expired tokens, in batches", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      partner: true,
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "1",
      ttlSeconds: 60,
    });
    await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "2",
      ttlSeconds: 60,
    });
    await drain(t);
    vi.advanceTimersByTime(60_000 + 86_400_000);
    await t.mutation(api.mutations.send, {
      partner: true,
      subjectRef: "u1",
      title: "live",
    });
    vi.advanceTimersByTime(5000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 3, partner: true }),
    ).toEqual({ deleted: 3, more: true });
    await drain(t);
    const partnerLeft: Record<string, { title?: string }[]> = JSON.parse(
      await dumpTables(t, "pushPartner"),
    );
    expect(partnerLeft.messages?.map((m) => m.title)).toEqual(["live"]);
    expect(
      await t.mutation(api.mutations.prune, { batch: 1, partner: true }),
    ).toEqual({ deleted: 0, more: false });
    await expect(
      t.mutation(api.mutations.prune, { batch: 0, partner: true }),
    ).rejects.toThrow(/batch/);

    await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u1",
    });
    respond(
      "api.push.apple.com",
      Response.json({ reason: "Unregistered" }, { status: 410 }),
    );
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "Hi" });
    await drain(t);
    expect(await dumpTables(t)).toMatch(/"providerTokens":\[\{/);
    vi.advanceTimersByTime(31 * 86_400_000);
    const pruned = await t.mutation(api.mutations.prune, {});
    expect(pruned.more).toBe(false);
    const left: Record<string, unknown[]> = JSON.parse(await dumpTables(t));
    expect([
      left.devices,
      left.messages,
      left.deliveries,
      left.providerTokens,
    ]).toEqual([[], [], [], []]);
  });

  test("the daily cron prunes with the default retention", async () => {
    const t = setup();
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "old" });
    await expect(t.mutation(api.mutations.prune, {})).resolves.toEqual({
      deleted: 0,
      more: false,
    });
  });
});

describe("provider tokens and secrets", () => {
  test("one cached APNs token serves many sends; ExpiredProviderToken mints a new one", async () => {
    const t = setup();
    const ios = await t.mutation(api.mutations.registerDevice, {
      address: apns(1),
      appRef: "ios",
      subjectRef: "u1",
    });
    const iosDevelopment = await t.mutation(api.mutations.registerDevice, {
      address: apns(2),
      appRef: "ios-dev",
      subjectRef: "u1",
    });
    const first = await t.mutation(api.mutations.send, {
      subjectRef: "u1",
      title: "1",
    });
    await drain(t);
    const { deliveries } = await statusOf(t, first.messageId);
    const sandbox = deliveries.find(
      (d) => d.deviceId === iosDevelopment.deviceId,
    );
    expect(sandbox).toMatchObject({
      providerMessageId: "apns-1",
      status: "sent",
    });
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "2" });
    await drain(t);
    const auth = calls.map((c) =>
      new Headers(c.init.headers).get("authorization"),
    );
    expect(new Set(auth).size).toBe(1);
    expect(calls.map((c) => c.url.host).sort()).toEqual([
      "api.push.apple.com",
      "api.push.apple.com",
      "api.sandbox.push.apple.com",
      "api.sandbox.push.apple.com",
    ]);
    vi.advanceTimersByTime(10_000);
    respond(
      "api.push.apple.com",
      Response.json({ reason: "ExpiredProviderToken" }, { status: 403 }),
    );
    const again = await t.mutation(api.mutations.send, {
      deviceIds: [ios.deviceId],
      title: "3",
    });
    await drain(t);
    expect(await firstDelivery(t, again.messageId)).toMatchObject({
      attempts: 2,
      status: "sent",
    });
    const after = calls
      .slice(4)
      .map((c) => new Headers(c.init.headers).get("authorization"));
    expect(after[0]).toBe(auth[0]);
    expect(after[1]).not.toBe(auth[0]);
  });

  test("the Google access token is exchanged once and reused", async () => {
    const t = setup();
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(1),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "Hi" });
    await drain(t);
    await t.mutation(api.mutations.registerDevice, {
      address: fcm(2),
      appRef: "android",
      subjectRef: "u1",
    });
    await t.mutation(api.mutations.send, { subjectRef: "u1", title: "Hi" });
    await drain(t);
    expect(hits("oauth2.googleapis.com")).toBe(1);
    expect(hits("fcm.googleapis.com")).toBe(3);
  });

  test("no key, token or content is left in any table or scheduled job, returned by a query, or logged", async () => {
    const t = setup();
    const d = await registerAll(t);
    respond("api.push.apple.com", new Response(null, { status: 503 }));
    respond(
      "fcm.googleapis.com",
      Response.json({ error: { status: "UNAUTHENTICATED" } }, { status: 401 }),
    );
    respond("push.example", new Response("down", { status: 500 }));
    respond("hook.example", new Error("connection reset"));
    const sent = await t.mutation(api.mutations.send, {
      body: "Private body",
      data: { privateKey: "private-value" },
      subjectRef: "u1",
      title: "Private title",
    });
    await drain(t);
    const first = await statusOf(t, sent.messageId);
    expect(first.deliveries.map((x) => [x.status, x.attempts])).toEqual([
      ["sent", 2],
      ["sent", 2],
      ["sent", 2],
      ["sent", 2],
    ]);
    respond(
      "api.push.apple.com",
      Response.json({ reason: "Unregistered" }, { status: 410 }),
    );
    respond(
      "fcm.googleapis.com",
      Response.json({ error: { status: "INVALID_ARGUMENT" } }, { status: 400 }),
    );
    respond("push.example", new Response(null, { status: 404 }));
    respond(
      "hook.example",
      ...Array.from({ length: 5 }, () => new Error("connection reset")),
    );
    const terminal = await t.mutation(api.mutations.send, {
      body: "Private body",
      data: { privateKey: "private-value" },
      subjectRef: "u1",
      title: "Private title",
    });
    const cancelled = await t.mutation(api.mutations.send, {
      body: "Private body",
      subjectRef: "u1",
      title: "Private title",
    });
    await t.mutation(api.mutations.cancel, { messageId: cancelled.messageId });
    await drain(t);
    const last = await statusOf(t, terminal.messageId);
    expect(last.deliveries.map((x) => x.status).sort()).toEqual([
      "failed",
      "failed",
      "invalid",
      "invalid",
    ]);
    const jwt =
      new Headers(
        calls.find((c) => c.url.host === "api.push.apple.com")?.init.headers,
      )
        .get("authorization")
        ?.replace("bearer ", "") ?? "";
    const vapidJwt =
      /t=([^,]+)/.exec(
        new Headers(
          calls.find((c) => c.url.host === "push.example")?.init.headers,
        ).get("authorization") ?? "",
      )?.[1] ?? "";
    expect(jwt.length).toBeGreaterThan(20);
    expect(vapidJwt.length).toBeGreaterThan(20);
    const pemLines = [keys.p8, keys.rsa]
      .flatMap((pem) => pem.split("\n"))
      .filter((line) => line.length > 0 && !line.startsWith("-----"));
    const secrets = [
      ...pemLines,
      keys.vapidPrivate,
      ACCESS_TOKEN,
      jwt,
      vapidJwt,
    ];
    const content = ["Private title", "Private body", "private-value"];
    const addresses = [
      apns(1).token,
      fcm(1).token,
      web(1).endpoint,
      hook(1).address,
    ];
    const stored = await dumpAll(t);
    expect(mounts.map((m) => m.mount)).toContain("push/apnsPool");
    expect(stored).toMatch(/push\/apnsPool: .*"fnArgs":\{"deliveryId"/);
    expect(stored).toMatch(/^push: .*"name":"internal_mutations:scrub"/m);
    expect(stored).toMatch(/^push: .*"name":"internal_mutations:onDelivery"/m);
    for (const s of [...secrets, ...content]) expect(stored).not.toContain(s);
    expect(await dumpTables(t)).toMatch(/"providerTokens":\[\{.*"cipher"/);
    const returned = JSON.stringify([
      await t.query(api.queries.status, { messageId: sent.messageId }),
      await t.query(api.queries.listDevices, { subjectRef: "u1" }),
      await t.query(api.queries.listBySubject, { subjectRef: "u1" }),
      await t.query(api.queries.hookEvents, {}),
    ]);
    for (const s of [...secrets, ...content, ...addresses])
      expect(returned).not.toContain(s);
    const logged = logs.join("\n");
    expect(logged).toContain("push.delivery.finished");
    for (const s of [...secrets, ...content, ...addresses])
      expect(logged).not.toContain(s);
    expect(d.ios).toBeDefined();
  });
});
