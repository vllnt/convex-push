import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { Workpool } from "@convex-dev/workpool";
import { createConvexLogger } from "@vllnt/logger/convex";
import type { FunctionHandle } from "convex/server";

import {
  BAD_TOKEN_BURST_LIMIT,
  DEFAULT_TTL_SECONDS,
  DEVICE_SENDS_PER_MINUTE,
  MAX_BATCH_DELIVERIES,
  MAX_DEVICES_PER_MESSAGE,
  MAX_REF_LENGTH,
  type Platform,
  ZERO_TTL_WINDOW_MS,
} from "../shared.js";

import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { env as environment, type MutationCtx } from "./_generated/server.js";
import { checkSendConfig, checkSendInput, isHandleString } from "./checks.js";
import { backoffDelay } from "./providers/http.js";
import { isConfigured } from "./providers/keys.js";
import {
  findOversize,
  isSilent,
  type PushContent,
} from "./providers/payload.js";
import { fail } from "./registry.js";
import type {
  AppConfig,
  DeliverOutcome,
  DeliveryEvent,
  MessageOptions,
  SendConfig,
  SendInput,
} from "./validators.js";

/** Component logger. Only ids, platforms and codes are ever logged. */
export const logger: ReturnType<typeof createConvexLogger> =
  createConvexLogger("push");

const limiter = new RateLimiter(components.rateLimiter, {
  badDeviceToken: {
    kind: "fixed window",
    period: 10 * MINUTE,
    rate: BAD_TOKEN_BURST_LIMIT,
  },
  device: {
    capacity: DEVICE_SENDS_PER_MINUTE,
    kind: "token bucket",
    period: MINUTE,
    rate: DEVICE_SENDS_PER_MINUTE,
  },
});

const POOLS = {
  apns: components.apnsPool,
  custom: components.customPool,
  fcm: components.fcmPool,
  webpush: components.webpushPool,
} as const;

/**
 * Narrow a stored handle string to a function handle. Handles are created by
 * the client with `createFunctionHandle`; the component treats them as opaque.
 * @param handle - The stored string.
 * @returns Whether it has the function-handle form.
 */
export function isMutationHandle(
  handle: string,
): handle is FunctionHandle<"mutation", DeliveryEvent, null> {
  return isHandleString(handle);
}

/**
 * APNs answers that mean the app's tokens are going to the wrong environment or
 * topic. A burst of them pauses the app.
 */
const BREAKER_CODES = new Set(["BadDeviceToken", "DeviceTokenNotForTopic"]);

/** The pool-wide parallelism setting; only a live send passes it. */
type PoolSetting = { maxParallelism?: number };

/**
 * Queue one send job. `maxParallelism` is the pool-wide setting, so only a live
 * send passes it; a retry leaves it out and the pool's setting as is.
 */
async function enqueueJob(
  ctx: MutationCtx,
  delivery: Pick<Doc<"deliveries">, "_id" | "platform">,
  { runAt, ...setting }: PoolSetting & { runAt: number },
): Promise<void> {
  const pool = new Workpool(POOLS[delivery.platform], {
    ...setting,
    retryActionsByDefault: false,
  });
  await pool.enqueueAction(
    ctx,
    internal.actions.deliver,
    { deliveryId: delivery._id },
    {
      context: { deliveryId: delivery._id },
      onComplete: internal.internal_mutations.onSendComplete,
      runAt,
    },
  );
}

/**
 * Erase title, body, data and overrides once no delivery is queued, when scrubbing is on.
 * @param ctx - Mutation context.
 * @param messageId - The message.
 */
export async function scrubIfDone(
  ctx: MutationCtx,
  messageId: Id<"messages">,
): Promise<void> {
  const message = await ctx.db.get("messages", messageId);
  if (!message?.scrub || message.scrubbedAt !== undefined) return;
  const pending = await ctx.db
    .query("deliveries")
    .withIndex("by_message", (q) => q.eq("messageId", message._id))
    .take(MAX_DEVICES_PER_MESSAGE + 1);
  if (pending.some((d) => d.status === "queued")) return;
  await ctx.db.patch("messages", message._id, {
    body: undefined,
    data: {},
    overrides: undefined,
    scrubbedAt: Date.now(),
    title: undefined,
  });
}

/** The delivery fields the hook event and the log need. */
export type FinishedDelivery = Pick<
  Doc<"deliveries">,
  | "_id"
  | "deviceId"
  | "errorCode"
  | "platform"
  | "provider"
  | "status"
  | "updatedAt"
>;

/** The message fields `finishDelivery` needs. */
export type MessageRef = Pick<Doc<"messages">, "_id" | "onDeliveryHandle">;

/**
 * Forget a deleted device's per-device rate-limit state, so the limiter does
 * not keep a row for every device ever sent to.
 * @param ctx - Mutation context.
 * @param deviceId - The deleted device.
 */
export async function forgetDevice(
  ctx: MutationCtx,
  deviceId: Id<"devices">,
): Promise<void> {
  await limiter.reset(ctx, "device", { key: deviceId });
}

/**
 * A delivery reached sent, failed or invalid: log it and schedule the host hook
 * (never inline, so a hook that throws cannot undo the record). The caller
 * scrubs the message (see `scrubIfDone`).
 * @param ctx - Mutation context.
 * @param delivery - The delivery after its final patch.
 * @param message - Its message.
 */
export async function finishDelivery(
  ctx: MutationCtx,
  delivery: FinishedDelivery,
  message: MessageRef,
): Promise<void> {
  const { _id: deliveryId, errorCode, platform, status } = delivery;
  logger.info("delivery.finished", {
    deliveryId,
    errorCode,
    platform,
    status,
  });
  const handle = message.onDeliveryHandle;
  if (handle === undefined || !isMutationHandle(handle) || status === "queued")
    return;
  try {
    await ctx.scheduler.runAfter(
      0,
      handle,
      deliveryEvent(delivery, message, status),
    );
  } catch {
    logger.warn("hook.schedule_failed", { deliveryId });
  }
}

/**
 * The event the host's `onDelivery` hook receives.
 * @param delivery - The finished delivery.
 * @param message - Its message.
 * @param status - Its final status.
 * @returns The event.
 */
function deliveryEvent(
  delivery: FinishedDelivery,
  message: MessageRef,
  status: DeliveryEvent["status"],
): DeliveryEvent {
  const { _id, deviceId, errorCode, platform, provider, updatedAt } = delivery;
  return {
    deliveryId: _id,
    deviceId,
    messageId: message._id,
    platform,
    ...(provider === undefined ? {} : { provider }),
    status,
    ...(errorCode === undefined ? {} : { errorCode }),
    at: updatedAt,
  };
}

/**
 * Scrub in a separate transaction, so recording one delivery does not read its
 * siblings and conflict with their completions.
 */
async function scheduleScrub(
  ctx: MutationCtx,
  message: Doc<"messages">,
): Promise<void> {
  if (message.scrub && message.scrubbedAt === undefined) {
    await ctx.scheduler.runAfter(0, internal.internal_mutations.scrub, {
      messageId: message._id,
    });
  }
}

/**
 * A `ctx.db.patch` value for a delivery, typed the way Convex types it: an
 * optional field set to `undefined` is removed from the row.
 */
type DeliveryPatch = {
  [K in keyof Doc<"deliveries">]?: undefined extends Doc<"deliveries">[K]
    ? Doc<"deliveries">[K] | undefined
    : Doc<"deliveries">[K];
};

/** The fields every final delivery patch sets. */
type FinalPatch = DeliveryPatch &
  Pick<Doc<"deliveries">, "attempts" | "status" | "updatedAt">;

async function setDelivery(
  ctx: MutationCtx,
  delivery: Doc<"deliveries">,
  patch: FinalPatch,
): Promise<FinishedDelivery> {
  await ctx.db.patch("deliveries", delivery._id, patch);
  return finished({ ...delivery, ...patch });
}

/**
 * The delivery fields `finishDelivery` reads. A field patched to `undefined`
 * was removed from the row, so this view leaves it out too.
 */
function finished(
  delivery: Pick<
    Doc<"deliveries">,
    "_id" | "deviceId" | "platform" | "status" | "updatedAt"
  > &
    Pick<DeliveryPatch, "errorCode" | "provider">,
): FinishedDelivery {
  const { _id, deviceId, errorCode, platform, provider, status, updatedAt } =
    delivery;
  return {
    _id,
    deviceId,
    platform,
    ...(provider === undefined ? {} : { provider }),
    status,
    ...(errorCode === undefined ? {} : { errorCode }),
    updatedAt,
  };
}

async function resolveDevices(
  ctx: MutationCtx,
  to: SendInput["to"],
): Promise<{
  devices: Doc<"devices">[];
  to: Doc<"messages">["to"];
}> {
  if ("subjectRef" in to) {
    const devices = await ctx.db
      .query("devices")
      .withIndex("by_subject_status", (q) =>
        q.eq("subjectRef", to.subjectRef).eq("status", "active"),
      )
      .take(MAX_DEVICES_PER_MESSAGE);
    if (devices.length === MAX_DEVICES_PER_MESSAGE)
      logger.warn("message.device_cap", { devices: devices.length });
    return { devices, to: { subjectRef: to.subjectRef } };
  }
  const ids = [...new Set(to.deviceIds)]
    .map((id) => ctx.db.normalizeId("devices", id))
    .filter((id) => id !== null);
  const rows = await Promise.all(ids.map((id) => ctx.db.get("devices", id)));
  return {
    devices: rows
      .filter((d) => d?.status === "active")
      .filter((d) => d !== null),
    to: { deviceIds: ids },
  };
}

function appMatches(
  app: AppConfig | undefined,
  address: Doc<"devices">["address"],
): app is AppConfig {
  if (app?.platform !== address.platform) return false;
  return (
    app.platform !== "custom" ||
    (address.platform === "custom" && app.provider === address.provider)
  );
}

type Plan = {
  apns?: { environment: "production" | "sandbox"; topic: string };
  errorCode?: string;
  provider?: string;
  senderHandle?: string;
  status: "failed" | "queued";
};

/**
 * The APNs apps whose burst breaker is open, checked once per app rather than
 * once per device.
 */
async function pausedApnsApps(
  ctx: MutationCtx,
  devices: Doc<"devices">[],
  apps: ReadonlyMap<string, AppConfig>,
): Promise<Set<string>> {
  const appReferences = new Set(
    devices
      .filter((d) => apps.get(d.appRef)?.platform === "apns")
      .map((d) => d.appRef),
  );
  const checks = await Promise.all(
    [...appReferences].map(async (key) => {
      const { ok } = await limiter.check(ctx, "badDeviceToken", { key });
      return { key, open: !ok };
    }),
  );
  return new Set(checks.filter((c) => c.open).map((c) => c.key));
}

/** What one send shares across its deliveries. */
type Fanout = {
  apps: ReadonlyMap<string, AppConfig>;
  expiresAt: number;
  messageId: Id<"messages">;
  now: number;
  paused: ReadonlySet<string>;
  pool: PoolSetting;
  providers: ReadonlyMap<string, string>;
  silent: boolean;
};

function planDelivery(device: Doc<"devices">, fanout: Fanout): Plan {
  const app = fanout.apps.get(device.appRef);
  if (!appMatches(app, device.address))
    return { errorCode: "APP_NOT_CONFIGURED", status: "failed" };
  if (app.platform === "custom") return planCustom(app.provider, fanout);
  if (!isConfigured(environment, app.platform))
    return { errorCode: "PROVIDER_NOT_CONFIGURED", status: "failed" };
  if (app.platform === "webpush" && fanout.silent)
    return { errorCode: "SILENT_NOT_SUPPORTED", status: "failed" };
  if (app.platform === "apns") {
    const target = { environment: app.environment, topic: app.topic };
    return fanout.paused.has(device.appRef)
      ? { apns: target, errorCode: "APP_PAUSED", status: "failed" }
      : { apns: target, status: "queued" };
  }
  return { status: "queued" };
}

function planCustom(provider: string, fanout: Fanout): Plan {
  const senderHandle = fanout.providers.get(provider);
  if (!senderHandle)
    return { errorCode: "PROVIDER_NOT_CONFIGURED", provider, status: "failed" };
  return { provider, senderHandle, status: "queued" };
}

/** What `enqueueMessage` returns. */
type Enqueued = {
  deduplicated: boolean;
  deliveries: number;
  messageId: Id<"messages">;
};

/**
 * Enqueue one message: validate, dedupe on the idempotency key, fan out to the
 * recipient's active devices, check each provider's payload size after
 * `rawJson` is merged, write one delivery per device and queue one job per
 * delivery in its provider's pool. Any error rolls the whole send back.
 * @param ctx - Mutation context.
 * @param input - The message.
 * @param limits - Send settings from the client, and what is left of a batch's
 *   delivery budget (`maxDeliveries`). The budget is checked before anything is
 *   written: on a real backend, writing a batch's extra deliveries first can
 *   run out of system operations before the check.
 * @param limits.config - Send settings from the client.
 * @param limits.maxDeliveries - What is left of a batch's delivery budget.
 * @returns The message id, its delivery count, and whether the send was a duplicate.
 */
export async function enqueueMessage(
  ctx: MutationCtx,
  input: SendInput,
  {
    config,
    maxDeliveries = MAX_DEVICES_PER_MESSAGE,
  }: { config: SendConfig; maxDeliveries?: number },
): Promise<Enqueued> {
  checkSendInput(input);
  checkSendConfig(config);
  const duplicate = await findDuplicate(ctx, input.idempotencyKey);
  if (duplicate) return duplicate;
  const { content, silent, ttlSeconds } = toMessageContent(input);
  const { devices, to } = await resolveDevices(ctx, input.to);
  checkFanout(content, devices, maxDeliveries);
  const now = Date.now();
  const expiresAt =
    now + (ttlSeconds === 0 ? ZERO_TTL_WINDOW_MS : ttlSeconds * 1000);
  const send = { config, content, expiresAt, now, silent, to };
  const message = await insertMessage(ctx, input, send);
  const messageId = message._id;
  const done = await fanOut(ctx, devices, { ...send, messageId });
  for (const delivery of done) await finishDelivery(ctx, delivery, message);
  await scrubIfDone(ctx, messageId);
  const deliveries = devices.length;
  logger.info("message.enqueued", { deliveries, messageId });
  return { deduplicated: false, deliveries, messageId };
}

/** The earlier send with this idempotency key, if any. */
async function findDuplicate(
  ctx: MutationCtx,
  idempotencyKey: string | undefined,
): Promise<Enqueued | undefined> {
  if (idempotencyKey === undefined) return undefined;
  const existing = await ctx.db
    .query("messages")
    .withIndex("by_idempotency_key", (q) =>
      q.eq("idempotencyKey", idempotencyKey),
    )
    .first();
  if (!existing) return undefined;
  const deliveries = await ctx.db
    .query("deliveries")
    .withIndex("by_message", (q) => q.eq("messageId", existing._id))
    .take(MAX_DEVICES_PER_MESSAGE);
  return {
    deduplicated: true,
    deliveries: deliveries.length,
    messageId: existing._id,
  };
}

/** The stored content of a new message, with its options filled in. */
function toMessageContent(input: SendInput): {
  content: PushContent;
  silent: boolean;
  ttlSeconds: number;
} {
  const silent = isSilent(input);
  const { body, data, overrides, title } = input;
  const options = toOptions(input, silent);
  const content: PushContent = {
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    data: data ?? {},
    options,
    ...(overrides === undefined ? {} : { overrides }),
  };
  return { content, silent, ttlSeconds: options.ttlSeconds };
}

/** A new message's options, with the priority and TTL defaults filled in. */
function toOptions(
  input: SendInput,
  silent: boolean,
): MessageOptions & { ttlSeconds: number } {
  // `optionFields` holds the optional collapseKey, badge, sound and category.
  const {
    body: _body,
    data: _data,
    idempotencyKey: _idempotencyKey,
    overrides: _overrides,
    priority,
    title: _title,
    to: _to,
    ttlSeconds,
    ...optionFields
  } = input;
  return {
    ...optionFields,
    priority: priority ?? (silent ? "normal" : "high"),
    ttlSeconds: ttlSeconds ?? DEFAULT_TTL_SECONDS,
  };
}

/** Refuse a send over the batch's delivery budget or over a provider's payload limit. */
function checkFanout(
  content: PushContent,
  devices: Doc<"devices">[],
  maxDeliveries: number,
): void {
  if (devices.length > maxDeliveries) {
    fail(
      "INVALID_ARGUMENT",
      `sendBatch fans out to more than ${String(MAX_BATCH_DELIVERIES)} deliveries; split it`,
    );
  }
  const oversize = findOversize(
    content,
    new Set<Platform>(devices.map((d) => d.address.platform)),
  );
  if (oversize) {
    fail(
      "PAYLOAD_TOO_LARGE",
      `${oversize.platform} payload is ${String(oversize.bytes)} bytes, over its ${String(oversize.limit)}-byte limit`,
    );
  }
}

/** Write the message row. */
async function insertMessage(
  ctx: MutationCtx,
  { idempotencyKey }: SendInput,
  {
    config,
    content,
    expiresAt,
    to,
  }: {
    config: SendConfig;
    content: PushContent;
    expiresAt: number;
    to: Doc<"messages">["to"];
  },
): Promise<MessageRef> {
  const { maxAttempts, onDeliveryHandle, scrub } = config;
  const messageId = await ctx.db.insert("messages", {
    to,
    ...content,
    ...(onDeliveryHandle === undefined ? {} : { onDeliveryHandle }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    expiresAt,
    maxAttempts,
    scrub,
  });
  return {
    _id: messageId,
    ...(onDeliveryHandle === undefined ? {} : { onDeliveryHandle }),
  };
}

/**
 * Write one delivery per device and queue the ones that can be sent.
 * @returns The deliveries that failed at once, to finish.
 */
async function fanOut(
  ctx: MutationCtx,
  devices: Doc<"devices">[],
  send: Pick<Fanout, "expiresAt" | "messageId" | "now" | "silent"> & {
    config: SendConfig;
  },
): Promise<FinishedDelivery[]> {
  const { config, ...shared } = send;
  const apps = new Map(config.apps.map((a) => [a.appRef, a.app]));
  const providers = new Map(
    config.providers.map((p) => [p.provider, p.handle]),
  );
  const fanout: Fanout = {
    ...shared,
    apps,
    paused: await pausedApnsApps(ctx, devices, apps),
    pool: { maxParallelism: config.maxParallelism },
    providers,
  };
  const results = await Promise.all(
    devices.map((device) => deliverTo(ctx, device, fanout)),
  );
  return results.filter((delivery) => delivery !== undefined);
}

/**
 * The plan for one delivery, after the device's fuse: a delivery the fuse
 * would delay past the message's expiry fails with TTL_EXPIRED.
 */
async function fusedPlan(
  ctx: MutationCtx,
  device: Doc<"devices">,
  fanout: Fanout,
): Promise<Plan> {
  const planned = planDelivery(device, fanout);
  // Check the fuse first and take a slot only for a queued delivery: one that
  // fails TTL_EXPIRED then does not hold the device's capacity.
  const fuse =
    planned.status === "queued"
      ? await limiter.check(ctx, "device", { key: device._id, reserve: true })
      : null;
  const expired = fanout.now + (fuse?.retryAfter ?? 0) >= fanout.expiresAt;
  return expired
    ? { ...planned, errorCode: "TTL_EXPIRED", status: "failed" }
    : planned;
}

/**
 * Take a slot from the device's fuse.
 * @param ctx - Mutation context.
 * @param deviceId - The device.
 * @returns How long the send must wait for the slot, in milliseconds.
 */
async function takeSlot(
  ctx: MutationCtx,
  deviceId: Id<"devices">,
): Promise<number> {
  const taken = await limiter.limit(ctx, "device", {
    key: deviceId,
    reserve: true,
  });
  return taken.retryAfter ?? 0;
}

/**
 * Write one device's delivery and queue its job.
 * @returns The delivery when it failed at once, to finish.
 */
async function deliverTo(
  ctx: MutationCtx,
  device: Doc<"devices">,
  fanout: Fanout,
): Promise<FinishedDelivery | undefined> {
  const plan = await fusedPlan(ctx, device, fanout);
  const retryAfter =
    plan.status === "queued" ? await takeSlot(ctx, device._id) : 0;
  const { messageId, now, pool } = fanout;
  const { platform } = device.address;
  const deliveryId = await ctx.db.insert("deliveries", {
    deviceId: device._id,
    messageId,
    platform,
    subjectRef: device.subjectRef,
    ...plan,
    attempts: 0,
    ...(plan.status === "queued" && retryAfter > 0
      ? { nextAttemptAt: now + retryAfter }
      : {}),
    updatedAt: now,
  });
  const row = { _id: deliveryId, platform };
  if (plan.status !== "queued")
    return finished({ ...row, deviceId: device._id, ...plan, updatedAt: now });
  await enqueueJob(ctx, row, { ...pool, runAt: now + retryAfter });
  return undefined;
}

/** Cut a provider-supplied string to the stored length cap. */
function clip(value: string | undefined): string | undefined {
  return value?.slice(0, MAX_REF_LENGTH);
}

/**
 * Apply one send outcome to a queued delivery: record it, invalidate a dead
 * device, or queue a retry until the attempt limit or the message's expiry.
 * A delivery that is no longer queued (cancelled) stays unchanged, but a dead
 * device it reports is still invalidated. A pruned delivery is ignored.
 * @param ctx - Mutation context.
 * @param deliveryId - The delivery.
 * @param outcome - What the send action returned.
 */
export async function applyOutcome(
  ctx: MutationCtx,
  deliveryId: Id<"deliveries">,
  outcome: DeliverOutcome,
): Promise<void> {
  const delivery = await ctx.db.get("deliveries", deliveryId);
  if (!delivery || outcome.status === "skip") return;
  if (delivery.status !== "queued") {
    await invalidateLate(ctx, delivery, outcome);
    return;
  }
  const code = outcome.status === "sent" ? undefined : clip(outcome.code);
  const message = await ctx.db.get("messages", delivery.messageId);
  if (!message) return;
  const applied: Applied = {
    base: {
      attempts: delivery.attempts + 1,
      httpStatus: outcome.httpStatus,
      nextAttemptAt: undefined,
      updatedAt: Date.now(),
    },
    delivery,
    message,
    ...(code === undefined ? {} : { code }),
  };
  if (await recordOutcome(ctx, applied, outcome))
    await scheduleScrub(ctx, message);
}

/**
 * An answer for a delivery that already finished: only a dead-address answer
 * still counts, for its device.
 */
async function invalidateLate(
  ctx: MutationCtx,
  delivery: Doc<"deliveries">,
  outcome: Exclude<DeliverOutcome, { status: "skip" }>,
): Promise<void> {
  if (outcome.status === "invalid")
    await invalidateDevice(ctx, delivery, {
      ...outcome,
      code: clip(outcome.code) ?? "INVALID",
    });
}

/** A queued delivery that got its send outcome, with the fields every patch sets. */
type Applied = {
  base: DeliveryPatch & Pick<Doc<"deliveries">, "attempts" | "updatedAt">;
  code?: string;
  delivery: Doc<"deliveries">;
  message: Doc<"messages">;
};

/**
 * Record one send outcome on its queued delivery.
 * @param ctx - Mutation context.
 * @param applied - The delivery, its message and the shared patch fields.
 * @param outcome - The send outcome.
 * @returns Whether the delivery finished; false when queued again.
 */
async function recordOutcome(
  ctx: MutationCtx,
  applied: Applied,
  outcome: Exclude<DeliverOutcome, { status: "skip" }>,
): Promise<boolean> {
  const { base, code } = applied;
  switch (outcome.status) {
    case "sent":
      await finishWith(ctx, applied, {
        errorCode: undefined,
        providerMessageId: clip(outcome.providerMessageId),
        sentAt: base.updatedAt,
        status: "sent",
      });
      return true;
    case "invalid":
      await recordInvalid(ctx, applied, outcome);
      return true;
    case "failed":
      await finishWith(ctx, applied, {
        errorCode: code ?? "FAILED",
        status: "failed",
      });
      return true;
    case "retry":
      return retryOrStop(ctx, applied, outcome.delayMs);
  }
}

/** Write a delivery's final patch, then log it and schedule the host hook. */
async function finishWith(
  ctx: MutationCtx,
  { base, delivery, message }: Applied,
  patch: DeliveryPatch & Pick<Doc<"deliveries">, "status">,
): Promise<void> {
  const done = await setDelivery(ctx, delivery, { ...base, ...patch });
  await finishDelivery(ctx, done, message);
}

/**
 * Queue a retry, or fail the delivery when out of attempts or when the retry
 * would come after the message expires.
 * @returns Whether the delivery finished; false when queued again.
 */
async function retryOrStop(
  ctx: MutationCtx,
  applied: Applied,
  delayMs: number | undefined,
): Promise<boolean> {
  const { base, code, delivery } = applied;
  const { attempts, updatedAt: now } = base;
  const nextAttemptAt = now + (delayMs ?? backoffDelay(attempts));
  const stop = stopCode(applied, nextAttemptAt);
  if (stop !== undefined) {
    await finishWith(ctx, applied, { errorCode: stop, status: "failed" });
    return true;
  }
  await ctx.db.patch("deliveries", delivery._id, {
    ...base,
    errorCode: code,
    nextAttemptAt,
  });
  await enqueueJob(ctx, delivery, { runAt: nextAttemptAt });
  logger.info("delivery.retry", {
    attempts,
    deliveryId: delivery._id,
    errorCode: code,
    platform: delivery.platform,
  });
  return false;
}

/** Why a retry must not happen: out of attempts, or past the message's expiry. */
function stopCode(
  { base, code, message }: Applied,
  nextAttemptAt: number,
): string | undefined {
  if (base.attempts >= message.maxAttempts) return code ?? "RETRY_LIMIT";
  if (nextAttemptAt >= message.expiresAt) return "TTL_EXPIRED";
  return undefined;
}

/** Where an `invalid` answer came from: Apple's 410 timestamp and the address the job sent to. */
type InvalidAnswer = {
  addressHash?: string;
  invalidSince?: number;
};

/**
 * Mark the delivery's device invalid, unless it registered again after the
 * provider says the address stopped working (Apple's 410 timestamp), or now
 * holds another address than the one the job sent to (a rotated token).
 */
async function invalidateDevice(
  ctx: MutationCtx,
  delivery: Doc<"deliveries">,
  answer: InvalidAnswer & { code: string },
): Promise<void> {
  const device = await ctx.db.get("devices", delivery.deviceId);
  const { addressHash, code, invalidSince } = answer;
  const registeredSince =
    invalidSince !== undefined &&
    device !== null &&
    device.lastSeenAt > invalidSince;
  const rotated =
    addressHash !== undefined &&
    device !== null &&
    device.addressHash !== addressHash;
  if (device?.status === "active" && !registeredSince && !rotated) {
    await ctx.db.patch("devices", device._id, {
      invalidCode: code,
      status: "invalid",
    });
  }
}

async function recordInvalid(
  ctx: MutationCtx,
  applied: Applied,
  answer: InvalidAnswer,
): Promise<void> {
  const { base, delivery, message } = applied;
  const code = applied.code ?? "INVALID";
  if (await pausesApp(ctx, delivery, code)) {
    await finishWith(ctx, applied, {
      errorCode: "APP_PAUSED",
      status: "failed",
    });
    return;
  }
  const done = await setDelivery(ctx, delivery, {
    ...base,
    errorCode: code,
    status: "invalid",
  });
  await invalidateDevice(ctx, delivery, { ...answer, code });
  await finishDelivery(ctx, done, message);
}

/**
 * Count an APNs wrong-environment or wrong-topic answer against its app's
 * breaker.
 * @returns Whether the breaker is open, so the app is paused.
 */
async function pausesApp(
  ctx: MutationCtx,
  delivery: Doc<"deliveries">,
  code: string,
): Promise<boolean> {
  const device = await ctx.db.get("devices", delivery.deviceId);
  if (!device || delivery.platform !== "apns" || !BREAKER_CODES.has(code))
    return false;
  const breaker = await limiter.limit(ctx, "badDeviceToken", {
    key: device.appRef,
  });
  if (breaker.ok) return false;
  logger.warn("app.paused", { appRef: device.appRef });
  return true;
}
