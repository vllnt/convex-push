import { type ObjectType, v } from "convex/values";

import {
  DEFAULT_PRUNE_BATCH,
  DEFAULT_RETENTION_MS,
  MAX_BATCH_DELIVERIES,
  MAX_BATCH_MESSAGES,
  MAX_DEVICES_PER_MESSAGE,
  MAX_PRUNE_BATCH,
  PRUNE_DEVICES_PER_PASS,
  PRUNE_GRACE_MS,
  PRUNE_MESSAGES_PER_PASS,
} from "../shared.js";

import { api } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import { mutation, type MutationCtx } from "./_generated/server.js";
import {
  enqueueMessage,
  finishDelivery,
  forgetDevice,
  logger,
  scrubIfDone,
} from "./queue.js";
import { addressHash, checkAddress, checkRef, fail } from "./registry.js";
import {
  deviceAddress,
  sendConfig,
  sendInput,
  sendResultView,
} from "./validators.js";

const registerArgs = {
  address: deviceAddress,
  appRef: v.string(),
  installRef: v.optional(v.string()),
  locale: v.optional(v.string()),
  subjectRef: v.string(),
};
type RegisterArgs = ObjectType<typeof registerArgs>;
/** When and under which address hash a registration saw its device. */
type Seen = { addressHash: string; lastSeenAt: number };

/**
 * Register or refresh a device. A known address is updated in place; an address
 * that moves to another subject is reassigned to it; a rotated token with a
 * known `installRef` (same app) replaces its row. An invalid device
 * becomes active again. `lastSeenAt` is refreshed on every call, so Apple's 410
 * timestamp can tell a later registration apart.
 * A disabled device stays disabled unless it moves to another subject.
 */
export const register = mutation({
  args: registerArgs,
  handler: async (ctx, args) => {
    checkRegisterArgs(args);
    const seen: Seen = {
      addressHash: await addressHash(args.address),
      lastSeenAt: Date.now(),
    };
    const existing = await findDevice(ctx, args, seen.addressHash);
    if (!existing) {
      const deviceId = await ctx.db.insert("devices", {
        address: args.address,
        addressHash: seen.addressHash,
        appRef: args.appRef,
        subjectRef: args.subjectRef,
        ...(args.installRef === undefined
          ? {}
          : { installRef: args.installRef }),
        ...(args.locale === undefined ? {} : { locale: args.locale }),
        lastSeenAt: seen.lastSeenAt,
        status: "active",
      });
      logger.info("device.registered", { deviceId });
      return { created: true, deviceId };
    }
    await refreshDevice(ctx, existing, { ...args, ...seen });
    return { created: false, deviceId: existing._id };
  },
  returns: v.object({ created: v.boolean(), deviceId: v.string() }),
});

function checkRegisterArgs(args: RegisterArgs): void {
  checkRef("subjectRef", args.subjectRef);
  checkRef("appRef", args.appRef);
  if (args.installRef !== undefined) checkRef("installRef", args.installRef);
  if (args.locale !== undefined && args.locale.length > 64)
    fail("INVALID_ARGUMENT", "locale must be at most 64 characters");
  checkAddress(args.address);
}

/** The known device for a registration: same address, else same install of the same app. */
async function findDevice(
  ctx: MutationCtx,
  args: RegisterArgs,
  hash: string,
): Promise<Doc<"devices"> | null> {
  const byAddress = await ctx.db
    .query("devices")
    .withIndex("by_address_hash", (q) => q.eq("addressHash", hash))
    .first();
  if (byAddress || args.installRef === undefined) return byAddress;
  return ctx.db
    .query("devices")
    .withIndex("by_install", (q) =>
      q.eq("installRef", args.installRef).eq("appRef", args.appRef),
    )
    .first();
}

/** Update a known device in place for a new registration. */
async function refreshDevice(
  ctx: MutationCtx,
  existing: Doc<"devices">,
  update: RegisterArgs & Seen,
): Promise<void> {
  const reassigned = existing.subjectRef !== update.subjectRef;
  const status: Doc<"devices">["status"] =
    existing.status === "disabled" && !reassigned ? "disabled" : "active";
  await ctx.db.patch("devices", existing._id, {
    address: update.address,
    addressHash: update.addressHash,
    appRef: update.appRef,
    installRef: update.installRef ?? existing.installRef,
    invalidCode: undefined,
    lastSeenAt: update.lastSeenAt,
    locale: update.locale ?? existing.locale,
    status,
    subjectRef: update.subjectRef,
  });
}

/**
 * Remove a device, for example on logout. Pass the device id or its address.
 * When `subjectRef` is given, only a device owned by that subject is removed.
 */
export const unregister = mutation({
  args: {
    address: v.optional(deviceAddress),
    deviceId: v.optional(v.string()),
    subjectRef: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if ((args.deviceId === undefined) === (args.address === undefined)) {
      fail("INVALID_ARGUMENT", "pass exactly one of deviceId or address");
    }
    const id =
      args.deviceId === undefined
        ? null
        : ctx.db.normalizeId("devices", args.deviceId);
    const hash =
      args.address === undefined ? null : await addressHash(args.address);
    const device = id
      ? await ctx.db.get("devices", id)
      : await findByAddressHash(ctx, hash);
    const owned =
      device !== null &&
      (args.subjectRef === undefined || device.subjectRef === args.subjectRef);
    if (owned) {
      await ctx.db.delete("devices", device._id);
      await forgetDevice(ctx, device._id);
    }
    return { removed: owned };
  },
  returns: v.object({ removed: v.boolean() }),
});

async function findByAddressHash(
  ctx: MutationCtx,
  hash: null | string,
): Promise<Doc<"devices"> | null> {
  if (hash === null) return null;
  return ctx.db
    .query("devices")
    .withIndex("by_address_hash", (q) => q.eq("addressHash", hash))
    .first();
}

/** Pause (`disabled`) or resume (`active`) one device. */
export const setDeviceStatus = mutation({
  args: {
    deviceId: v.string(),
    status: v.union(v.literal("active"), v.literal("disabled")),
    subjectRef: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("devices", args.deviceId);
    const device = id ? await ctx.db.get("devices", id) : null;
    if (
      !device ||
      (args.subjectRef !== undefined && device.subjectRef !== args.subjectRef)
    )
      return { updated: false };
    await ctx.db.patch("devices", device._id, {
      invalidCode: undefined,
      status: args.status,
    });
    return { updated: true };
  },
  returns: v.object({ updated: v.boolean() }),
});

/** Enqueue one message and fan it out to the recipient's active devices. */
export const send = mutation({
  args: { config: sendConfig, message: sendInput },
  handler: async (ctx, { config, message }) =>
    enqueueMessage(ctx, message, { config }),
  returns: sendResultView,
});

/**
 * Enqueue up to 100 messages and 100 deliveries in one transaction. If one
 * is refused, or the batch fans out to more deliveries, none is queued.
 */
export const sendBatch = mutation({
  args: { config: sendConfig, messages: v.array(sendInput) },
  handler: async (ctx, { config, messages }) => {
    if (messages.length > MAX_BATCH_MESSAGES)
      fail(
        "INVALID_ARGUMENT",
        `sendBatch accepts at most ${String(MAX_BATCH_MESSAGES)} messages`,
      );
    const results = [];
    let deliveries = 0;
    for (const message of messages) {
      const result = await enqueueMessage(ctx, message, {
        config,
        maxDeliveries: MAX_BATCH_DELIVERIES - deliveries,
      });
      deliveries += result.deduplicated ? 0 : result.deliveries;
      results.push(result);
    }
    return results;
  },
  returns: v.array(sendResultView),
});

/** Cancel a message: every queued delivery ends as failed with `CANCELLED`. */
export const cancel = mutation({
  args: { messageId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("messages", args.messageId);
    const message = id ? await ctx.db.get("messages", id) : null;
    if (!message) return { cancelled: 0 };
    const queued = await ctx.db
      .query("deliveries")
      .withIndex("by_message", (q) => q.eq("messageId", message._id))
      .take(MAX_DEVICES_PER_MESSAGE);
    const now = Date.now();
    let cancelled = 0;
    for (const delivery of queued.filter((d) => d.status === "queued")) {
      const patch = {
        errorCode: "CANCELLED",
        nextAttemptAt: undefined,
        status: "failed",
        updatedAt: now,
      } as const;
      await ctx.db.patch("deliveries", delivery._id, patch);
      await finishDelivery(ctx, { ...delivery, ...patch }, message);
      cancelled += 1;
    }
    await scrubIfDone(ctx, message._id);
    return { cancelled };
  },
  returns: v.object({ cancelled: v.number() }),
});

/**
 * Delete messages older than the retention window (and expired more than a day
 * ago, so no send job is still on its way) with their deliveries, devices
 * invalid and unseen for that long, and expired cached tokens. One pass deletes
 * about `batch` rows (default 1,000, also the cap; at most 100 devices) and
 * reschedules itself while there is more. Idempotent.
 */
export const prune = mutation({
  args: { batch: v.optional(v.number()), retentionMs: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { batch, retentionMs } = checkPruneArgs(args);
    const now = Date.now();
    const cutoff = now - retentionMs;
    const messages = await pruneMessages(ctx, batch, { cutoff, now });
    const room = Math.max(batch - messages.deleted, 0);
    const devices = await pruneDevices(ctx, cutoff, room);
    const tokens = await pruneTokens(ctx, now);
    const more = messages.more || devices.more;
    if (more)
      await ctx.scheduler.runAfter(0, api.mutations.prune, {
        batch,
        retentionMs,
      });
    return { deleted: messages.deleted + devices.deleted + tokens, more };
  },
  returns: v.object({ deleted: v.number(), more: v.boolean() }),
});

function checkPruneArgs(args: { batch?: number; retentionMs?: number }): {
  batch: number;
  retentionMs: number;
} {
  const retentionMs = args.retentionMs ?? DEFAULT_RETENTION_MS;
  const batch = args.batch ?? DEFAULT_PRUNE_BATCH;
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_PRUNE_BATCH) {
    fail(
      "INVALID_ARGUMENT",
      `batch must be an integer from 1 to ${String(MAX_PRUNE_BATCH)}`,
    );
  }
  if (!Number.isFinite(retentionMs) || retentionMs < 0)
    fail("INVALID_ARGUMENT", "retentionMs must be a non-negative number");
  return { batch, retentionMs };
}

type Pruned = { deleted: number; more: boolean };

/** Delete old, long-expired messages with their deliveries, whole messages only. */
async function pruneMessages(
  ctx: MutationCtx,
  batch: number,
  { cutoff, now }: { cutoff: number; now: number },
): Promise<Pruned> {
  const pageSize = Math.min(batch, PRUNE_MESSAGES_PER_PASS);
  const old = await ctx.db
    .query("messages")
    .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
    .take(pageSize);
  const doomed = old.filter((m) => m.expiresAt + PRUNE_GRACE_MS < now);
  const pages = await Promise.all(
    doomed.map(async (message) => ({
      deliveries: await ctx.db
        .query("deliveries")
        .withIndex("by_message", (q) => q.eq("messageId", message._id))
        .take(MAX_DEVICES_PER_MESSAGE + 1),
      message,
    })),
  );
  const { deleted, stopped } = await deletePages(ctx, pages, batch);
  return {
    deleted,
    more: stopped || (old.length === pageSize && doomed.length > 0),
  };
}

/** Delete messages with their deliveries until the next one would pass `batch` rows. */
async function deletePages(
  ctx: MutationCtx,
  pages: { deliveries: Doc<"deliveries">[]; message: Doc<"messages"> }[],
  batch: number,
): Promise<{ deleted: number; stopped: boolean }> {
  let deleted = 0;
  let stopped = false;
  const deletions: Promise<void>[] = [];
  for (const { deliveries, message } of pages) {
    if (deleted > 0 && deleted + deliveries.length + 1 > batch) {
      stopped = true;
      break;
    }
    deletions.push(
      ...deliveries.map((d) => ctx.db.delete("deliveries", d._id)),
      ctx.db.delete("messages", message._id),
    );
    deleted += deliveries.length + 1;
  }
  await Promise.all(deletions);
  return { deleted, stopped };
}

/** Delete devices invalid and unseen since `cutoff`, up to `room` and the per-pass cap. */
async function pruneDevices(
  ctx: MutationCtx,
  cutoff: number,
  room: number,
): Promise<Pruned> {
  const limit = Math.min(room, PRUNE_DEVICES_PER_PASS);
  const devices = await ctx.db
    .query("devices")
    .withIndex("by_status_seen", (q) =>
      q.eq("status", "invalid").lt("lastSeenAt", cutoff),
    )
    .take(limit);
  for (const device of devices) {
    await ctx.db.delete("devices", device._id);
    await forgetDevice(ctx, device._id);
  }
  return { deleted: devices.length, more: devices.length === limit };
}

/** Delete expired cached provider tokens. */
async function pruneTokens(ctx: MutationCtx, now: number): Promise<number> {
  const tokens = await ctx.db
    .query("providerTokens")
    .take(PRUNE_MESSAGES_PER_PASS);
  const expired = tokens.filter((t) => t.expiresAt < now);
  await Promise.all(expired.map((t) => ctx.db.delete("providerTokens", t._id)));
  return expired.length;
}
