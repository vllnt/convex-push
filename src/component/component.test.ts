/// <reference types="vite/client" />
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import type { WorkId } from "@convex-dev/workpool";
import workpoolTest from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "./_generated/api.js";
import type { Id } from "./_generated/dataModel.js";
import { checkSendConfig, checkSendInput } from "./checks.js";
import crons from "./crons.js";
import { isPublicHttpsUrl } from "./registry.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const t = convexTest(schema, modules);
  for (const pool of ["apnsPool", "fcmPool", "webpushPool", "customPool"])
    workpoolTest.register(t, pool);
  rateLimiterTest.register(t, "rateLimiter");
  return t;
}
type T = ReturnType<typeof setup>;

/** One queued delivery to one custom device, written straight to the tables. */
async function seed(
  t: T,
  maxAttempts = 5,
  onDeliveryHandle?: string,
): Promise<{ deliveryId: Id<"deliveries">; messageId: Id<"messages"> }> {
  return t.run(async (ctx) => {
    const now = Date.now();
    const deviceId = await ctx.db.insert("devices", {
      address: {
        address: "https://hook.example/d/1",
        platform: "custom",
        provider: "webhook",
      },
      addressHash: "hash",
      appRef: "desktop",
      lastSeenAt: now,
      status: "active",
      subjectRef: "u1",
    });
    const messageId = await ctx.db.insert("messages", {
      data: {},
      expiresAt: now + 3_600_000,
      maxAttempts,
      options: { priority: "high", ttlSeconds: 3600 },
      scrub: true,
      title: "Hi",
      to: { subjectRef: "u1" },
      ...(onDeliveryHandle === undefined ? {} : { onDeliveryHandle }),
    });
    const deliveryId = await ctx.db.insert("deliveries", {
      attempts: 0,
      deviceId,
      messageId,
      platform: "custom",
      provider: "webhook",
      status: "queued",
      subjectRef: "u1",
      updatedAt: now,
    });
    return { deliveryId, messageId };
  });
}

function isWorkId(value: string): value is WorkId {
  return value.length > 0;
}

/** A work id for completion callbacks invoked directly, outside a pool run. */
function workId(value: string): WorkId {
  if (!isWorkId(value)) throw new Error("empty work id");
  return value;
}

async function delivery(t: T, id: Id<"deliveries">) {
  return t.run((ctx) => ctx.db.get("deliveries", id));
}

describe("workpool completion", () => {
  test("a send action that threw is a retry; a cancelled job ends as CANCELLED", async () => {
    const t = setup();
    const a = await seed(t);
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId: a.deliveryId },
      result: { error: "boom", kind: "failed" },
      workId: workId("w1"),
    });
    expect(await delivery(t, a.deliveryId)).toMatchObject({
      attempts: 1,
      errorCode: "SENDER_ERROR",
      status: "queued",
    });
    const b = await seed(t);
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId: b.deliveryId },
      result: { kind: "canceled" },
      workId: workId("w2"),
    });
    expect(await delivery(t, b.deliveryId)).toMatchObject({
      errorCode: "CANCELLED",
      status: "failed",
    });
  });

  test("a malformed action result fails the delivery; outcomes without a code get a default one", async () => {
    const t = setup();
    const cases: [unknown, string, number][] = [
      [{ nope: true }, "SENDER_BAD_RESULT", 5],
      [null, "SENDER_BAD_RESULT", 5],
      [{ status: "invalid" }, "INVALID", 5],
      [{ status: "failed" }, "FAILED", 5],
      [{ status: "retry" }, "RETRY_LIMIT", 1],
    ];
    for (const [returnValue, code, maxAttempts] of cases) {
      const { deliveryId } = await seed(t, maxAttempts);
      await t.mutation(internal.internal_mutations.onSendComplete, {
        context: { deliveryId },
        result: { kind: "success", returnValue },
        workId: workId("w"),
      });
      const row = await delivery(t, deliveryId);
      expect(row?.errorCode).toBe(code);
    }
  });

  test("an outcome for a delivery whose message is gone changes nothing", async () => {
    const t = setup();
    const { deliveryId, messageId } = await seed(t);
    await t.run((ctx) => ctx.db.delete("messages", messageId));
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId },
      result: { kind: "success", returnValue: { status: "sent" } },
      workId: workId("w"),
    });
    expect(await delivery(t, deliveryId)).toMatchObject({
      attempts: 0,
      status: "queued",
    });
    expect(await t.query(internal.queries.loadJob, { deliveryId })).toBeNull();
  });

  test("a cancelled delivery stays cancelled, but a dead device it reports is still invalidated", async () => {
    const t = setup();
    const { deliveryId } = await seed(t);
    const cancelled = { errorCode: "CANCELLED", status: "failed" } as const;
    await t.run((ctx) => ctx.db.patch("deliveries", deliveryId, cancelled));
    const complete = (returnValue: unknown) =>
      t.mutation(internal.internal_mutations.onSendComplete, {
        context: { deliveryId },
        result: { kind: "success", returnValue },
        workId: workId("w"),
      });
    const device = async () => t.run((ctx) => ctx.db.query("devices").first());
    await complete({ status: "sent" });
    expect(await device()).toMatchObject({ status: "active" });
    await complete({ status: "invalid" });
    expect(await device()).toMatchObject({
      invalidCode: "INVALID",
      status: "invalid",
    });
    await t.run(async (ctx) => {
      const [row] = await ctx.db.query("devices").take(1);
      if (row)
        await ctx.db.patch("devices", row._id, {
          invalidCode: undefined,
          status: "active",
        });
    });
    await complete({ code: "Unregistered", status: "invalid" });
    expect(await delivery(t, deliveryId)).toMatchObject({
      ...cancelled,
      attempts: 0,
    });
    expect(await device()).toMatchObject({
      invalidCode: "Unregistered",
      status: "invalid",
    });
  });

  test("provider-supplied ids and codes are stored at most 256 characters long", async () => {
    const t = setup();
    const long = "x".repeat(300);
    const a = await seed(t);
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId: a.deliveryId },
      result: {
        kind: "success",
        returnValue: { providerMessageId: long, status: "sent" },
      },
      workId: workId("w"),
    });
    const row = await delivery(t, a.deliveryId);
    expect(row?.providerMessageId).toHaveLength(256);
    const b = await seed(t);
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId: b.deliveryId },
      result: {
        kind: "success",
        returnValue: { code: long, status: "failed" },
      },
      workId: workId("w"),
    });
    const rowB = await delivery(t, b.deliveryId);
    expect(rowB?.errorCode).toHaveLength(256);
  });

  test("a hook that cannot be scheduled is logged and the delivery is still recorded", async () => {
    const t = setup();
    const lines: unknown[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) =>
        lines.push(...args),
      );
    }
    const { deliveryId } = await seed(
      t,
      5,
      "function://unmounted;hooks:onDelivery",
    );
    await t.mutation(internal.internal_mutations.onSendComplete, {
      context: { deliveryId },
      result: { kind: "success", returnValue: { status: "sent" } },
      workId: workId("w"),
    });
    expect(await delivery(t, deliveryId)).toMatchObject({
      attempts: 1,
      status: "sent",
    });
    expect(JSON.stringify(lines)).toContain("hook.schedule_failed");
    vi.restoreAllMocks();
  });
});

/** An APNs app config with this topic. */
const apns = (topic: string) => ({
  app: {
    environment: "production" as const,
    platform: "apns" as const,
    topic,
  },
  appRef: "ios",
});

describe("input checks", () => {
  const config = {
    apps: [],
    maxAttempts: 5,
    maxParallelism: 10,
    providers: [],
    scrub: true,
  };

  test("values sent as HTTP headers must be printable ASCII", () => {
    expect(() => {
      checkSendConfig({ ...config, apps: [apns("com.example.app")] });
    }).not.toThrow();
    expect(() => {
      checkSendConfig({ ...config, apps: [apns("com.example app")] });
    }).toThrow(/topic/);
    expect(() => {
      checkSendConfig({ ...config, apps: [apns("com.example\r\nx: y")] });
    }).toThrow(/topic/);
    expect(() => {
      checkSendInput({ collapseKey: "ticket 42", to: { subjectRef: "u1" } });
    }).not.toThrow();
    expect(() => {
      checkSendInput({ collapseKey: "a\nb", to: { subjectRef: "u1" } });
    }).toThrow(/collapseKey/);
    expect(() => {
      checkSendInput({ collapseKey: "", to: { subjectRef: "u1" } });
    }).toThrow(/collapseKey/);
  });

  test("Web Push endpoints must be https to a public host name", () => {
    expect(isPublicHttpsUrl("https://fcm.googleapis.com/fcm/send/abc")).toBe(
      true,
    );
    for (const url of [
      "http://push.example/s",
      "https://push.example:8443/s",
      "https://someone@push.example/s",
      "https://:x@push.example/s",
      "https://127.0.0.1/s",
      "https://[::1]/s",
      "https://intranet/s",
      "https://localhost/s",
      "https://api.localhost/s",
      "https://printer.local/s",
      "https://metadata.google.internal/s",
      "https://router.lan/s",
      "https://nas.home.arpa/s",
      "https://localhost./s",
      "https://metadata.google.internal./s",
      "https://push.example./s",
      "https://api.corp/s",
      "https://db.svc/s",
      "https://host.localdomain/s",
      "https://intranet.intranet/s",
      "https://site.test/s",
      "not a url",
    ]) {
      expect(isPublicHttpsUrl(url)).toBe(false);
    }
  });
});

describe("token rows", () => {
  const slot = { audience: "https://push.example", credentialRef: "ref" };
  const row = (byte: number, refreshAfter: number) => ({
    ...slot,
    cipher: new Uint8Array([byte]).buffer,
    expiresAt: refreshAfter + 1000,
    iv: new Uint8Array(12).buffer,
    mintedAt: Date.now(),
    refreshAfter,
  });

  test("a fresh stored token wins over a newer mint; a stale one is replaced", async () => {
    const t = setup();
    const first = await t.mutation(
      internal.internal_mutations.storeToken,
      row(1, Date.now() + 1000),
    );
    const second = await t.mutation(
      internal.internal_mutations.storeToken,
      row(2, Date.now() + 5000),
    );
    expect(new Uint8Array(second.cipher)).toEqual(new Uint8Array(first.cipher));
    vi.advanceTimersByTime(2000);
    const third = await t.mutation(
      internal.internal_mutations.storeToken,
      row(3, Date.now() + 5000),
    );
    expect([...new Uint8Array(third.cipher)]).toEqual([3]);
    expect(await t.query(internal.queries.loadToken, slot)).toMatchObject({
      refreshAfter: Date.now() + 5000,
    });
  });

  test("dropping a token that is not stored is a no-op", async () => {
    const t = setup();
    await expect(
      t.mutation(internal.internal_mutations.dropToken, slot),
    ).resolves.toBeNull();
  });
});

describe("prune", () => {
  test("runs with default settings and refuses a negative retention", async () => {
    const t = setup();
    await seed(t);
    expect(await t.mutation(api.mutations.prune, {})).toEqual({
      deleted: 0,
      more: false,
    });
    await expect(
      t.mutation(api.mutations.prune, { retentionMs: -1 }),
    ).rejects.toThrow(/retentionMs/);
    await expect(
      t.mutation(api.mutations.prune, { retentionMs: Number.NaN }),
    ).rejects.toThrow(/retentionMs/);
  });

  test("a daily cron prunes with the defaults", () => {
    expect(Object.keys(crons.crons)).toEqual(["push:prune"]);
    expect(crons.crons["push:prune"]).toMatchObject({
      schedule: { hours: 24, type: "interval" },
    });
  });
});
