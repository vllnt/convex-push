import { v } from "convex/values";

import { deviceAddress, type Push } from "../../src/client/index.js";

import { components } from "./_generated/api.js";
import { mutation } from "./_generated/server.js";
import {
  partner,
  push,
  pushWithFailingHook,
  sendArgs,
  sendReturns,
} from "./clients.js";

/** Register a device for a subject (on the main mount, or the partner mount). */
export const registerDevice = mutation({
  args: {
    address: deviceAddress,
    appRef: v.string(),
    installRef: v.optional(v.string()),
    locale: v.optional(v.string()),
    partner: v.optional(v.boolean()),
    subjectRef: v.string(),
  },
  handler: async (ctx, { partner: usePartner, ...args }) =>
    (usePartner ? partner : push).register(ctx, args),
  returns: v.object({ created: v.boolean(), deviceId: v.string() }),
});

/** Remove a device by id or address, optionally only if the subject owns it. */
export const unregisterDevice = mutation({
  args: {
    subjectRef: v.optional(v.string()),
    target: v.union(
      v.object({ deviceId: v.string() }),
      v.object({ address: deviceAddress }),
    ),
  },
  handler: async (ctx, { subjectRef, target }) =>
    push.unregister(ctx, {
      ...target,
      ...(subjectRef === undefined ? {} : { subjectRef }),
    }),
  returns: v.object({ removed: v.boolean() }),
});

/** Test-only: calls the component directly, bypassing the client's app checks, to exercise the component's own guards. Never deploy. */
export const registerRaw = mutation({
  args: {
    address: deviceAddress,
    appRef: v.string(),
    installRef: v.optional(v.string()),
    locale: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) =>
    ctx.runMutation(components.push.mutations.register, args),
  returns: v.object({ created: v.boolean(), deviceId: v.string() }),
});

/** Test-only: calls the component's send directly with explicit settings, to exercise its config checks. Never deploy. */
export const sendRaw = mutation({
  args: {
    appRef: v.string(),
    handle: v.string(),
    maxAttempts: v.number(),
    maxParallelism: v.number(),
    onDeliveryHandle: v.optional(v.string()),
    provider: v.string(),
    subjectRef: v.string(),
    title: v.string(),
  },
  handler: async (ctx, args) =>
    ctx.runMutation(components.push.mutations.send, {
      config: {
        apps: [{ app: { platform: "fcm" }, appRef: args.appRef }],
        providers: [{ handle: args.handle, provider: args.provider }],
        ...(args.onDeliveryHandle === undefined
          ? {}
          : { onDeliveryHandle: args.onDeliveryHandle }),
        maxAttempts: args.maxAttempts,
        maxParallelism: args.maxParallelism,
        scrub: true,
      },
      message: { title: args.title, to: { subjectRef: args.subjectRef } },
    }),
  returns: sendReturns,
});

/** Test-only: calls the component directly to exercise its own argument checks. Never deploy. */
export const unregisterRaw = mutation({
  args: {
    address: v.optional(deviceAddress),
    deviceId: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    ctx.runMutation(components.push.mutations.unregister, args),
  returns: v.object({ removed: v.boolean() }),
});

/** Pause or resume one device. */
export const setDeviceStatus = mutation({
  args: {
    deviceId: v.string(),
    status: v.union(v.literal("active"), v.literal("disabled")),
    subjectRef: v.optional(v.string()),
  },
  handler: async (ctx, args) => push.setDeviceStatus(ctx, args),
  returns: v.object({ updated: v.boolean() }),
});

/**
 * The mount a send goes through.
 * @param usePartner - Send through the second mount.
 * @param failingHook - Send through the mount whose delivery hook throws.
 * @returns The client.
 */
function clientFor(usePartner?: boolean, failingHook?: boolean): Push {
  if (usePartner) return partner;
  return failingHook ? pushWithFailingHook : push;
}

/** Send one message to a subject or to named devices. */
export const send = mutation({
  args: { ...sendArgs, partner: v.optional(v.boolean()) },
  handler: async (
    ctx,
    { deviceIds, failingHook, partner: usePartner, subjectRef, ...rest },
  ) => {
    const client = clientFor(usePartner, failingHook);
    const to = deviceIds ? { deviceIds } : { subjectRef: subjectRef ?? "" };
    return client.send(ctx, { to, ...rest });
  },
  returns: sendReturns,
});

/**
 * Test-only: builds `data` inside the host, since a key Convex cannot store
 * cannot even be passed in from outside. Never deploy.
 */
export const sendWithDataKey = mutation({
  args: {
    batch: v.optional(v.boolean()),
    key: v.string(),
    subjectRef: v.string(),
  },
  handler: async (ctx, { batch, key, subjectRef }) => {
    const message = { data: { [key]: "v" }, title: "Hi", to: { subjectRef } };
    const results = batch
      ? await push.sendBatch(ctx, [message])
      : [await push.send(ctx, message)];
    return results.length;
  },
  returns: v.number(),
});

/** Send the same message to a list of subjects in one transaction. */
export const sendBatch = mutation({
  args: {
    body: v.optional(v.string()),
    idempotencyKey: v.optional(v.string()),
    subjectRefs: v.array(v.string()),
    title: v.string(),
    ttlSeconds: v.optional(v.number()),
  },
  handler: async (ctx, { subjectRefs, ...message }) =>
    push.sendBatch(
      ctx,
      subjectRefs.map((subjectRef) => ({ to: { subjectRef }, ...message })),
    ),
  returns: v.array(sendReturns),
});

/** Cancel a message's queued deliveries. */
export const cancel = mutation({
  args: { messageId: v.string() },
  handler: async (ctx, args) => push.cancel(ctx, args.messageId),
  returns: v.object({ cancelled: v.number() }),
});

/** Run the retention sweep now. */
export const prune = mutation({
  args: { batch: v.optional(v.number()), partner: v.optional(v.boolean()) },
  handler: async (ctx, { partner: usePartner, ...options }) =>
    usePartner ? partner.prune(ctx, options) : push.prune(ctx),
  returns: v.object({ deleted: v.number(), more: v.boolean() }),
});
