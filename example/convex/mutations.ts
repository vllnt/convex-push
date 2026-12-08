import { v } from "convex/values";
import { deviceAddress } from "../../src/client/index.js";
import { components } from "./_generated/api.js";
import { mutation } from "./_generated/server.js";
import { partner, push, pushWithFailingHook, sendArgs, sendReturns } from "./clients.js";

/** Register a device for a subject (on the main mount, or the partner mount). */
export const registerDevice = mutation({
  args: {
    subjectRef: v.string(),
    appRef: v.string(),
    address: deviceAddress,
    installRef: v.optional(v.string()),
    locale: v.optional(v.string()),
    partner: v.optional(v.boolean()),
  },
  returns: v.object({ deviceId: v.string(), created: v.boolean() }),
  handler: async (ctx, { partner: usePartner, ...args }) => (usePartner ? partner : push).register(ctx, args),
});

/** Remove a device by id or address, optionally only if the subject owns it. */
export const unregisterDevice = mutation({
  args: {
    target: v.union(v.object({ deviceId: v.string() }), v.object({ address: deviceAddress })),
    subjectRef: v.optional(v.string()),
  },
  returns: v.object({ removed: v.boolean() }),
  handler: async (ctx, { target, subjectRef }) => push.unregister(ctx, { ...target, ...(subjectRef === undefined ? {} : { subjectRef }) }),
});

/** Test-only: calls the component directly, bypassing the client's app checks, to exercise the component's own guards. Never deploy. */
export const registerRaw = mutation({
  args: { subjectRef: v.string(), appRef: v.string(), address: deviceAddress, installRef: v.optional(v.string()), locale: v.optional(v.string()) },
  returns: v.object({ deviceId: v.string(), created: v.boolean() }),
  handler: async (ctx, args) => ctx.runMutation(components.push.mutations.register, args),
});

/** Test-only: calls the component's send directly with explicit settings, to exercise its config checks. Never deploy. */
export const sendRaw = mutation({
  args: {
    subjectRef: v.string(),
    title: v.string(),
    maxAttempts: v.number(),
    maxParallelism: v.number(),
    appRef: v.string(),
    provider: v.string(),
    handle: v.string(),
    onDeliveryHandle: v.optional(v.string()),
  },
  returns: sendReturns,
  handler: async (ctx, args) =>
    ctx.runMutation(components.push.mutations.send, {
      message: { to: { subjectRef: args.subjectRef }, title: args.title },
      config: {
        apps: [{ appRef: args.appRef, app: { platform: "fcm" } }],
        providers: [{ provider: args.provider, handle: args.handle }],
        ...(args.onDeliveryHandle === undefined ? {} : { onDeliveryHandle: args.onDeliveryHandle }),
        maxAttempts: args.maxAttempts,
        maxParallelism: args.maxParallelism,
        scrub: true,
      },
    }),
});

/** Test-only: calls the component directly to exercise its own argument checks. Never deploy. */
export const unregisterRaw = mutation({
  args: { deviceId: v.optional(v.string()), address: v.optional(deviceAddress) },
  returns: v.object({ removed: v.boolean() }),
  handler: async (ctx, args) => ctx.runMutation(components.push.mutations.unregister, args),
});

/** Pause or resume one device. */
export const setDeviceStatus = mutation({
  args: { deviceId: v.string(), status: v.union(v.literal("active"), v.literal("disabled")), subjectRef: v.optional(v.string()) },
  returns: v.object({ updated: v.boolean() }),
  handler: async (ctx, args) => push.setDeviceStatus(ctx, args),
});

/** Send one message to a subject or to named devices. */
export const send = mutation({
  args: { ...sendArgs, partner: v.optional(v.boolean()) },
  returns: sendReturns,
  handler: async (ctx, { subjectRef, deviceIds, failingHook, partner: usePartner, ...rest }) => {
    const client = usePartner ? partner : failingHook ? pushWithFailingHook : push;
    const to = deviceIds ? { deviceIds } : { subjectRef: subjectRef ?? "" };
    return client.send(ctx, { to, ...rest });
  },
});

/**
 * Test-only: builds `data` inside the host, since a key Convex cannot store
 * cannot even be passed in from outside. Never deploy.
 */
export const sendWithDataKey = mutation({
  args: { subjectRef: v.string(), key: v.string(), batch: v.optional(v.boolean()) },
  returns: v.number(),
  handler: async (ctx, { subjectRef, key, batch }) => {
    const message = { to: { subjectRef }, title: "Hi", data: { [key]: "v" } };
    const results = batch ? await push.sendBatch(ctx, [message]) : [await push.send(ctx, message)];
    return results.length;
  },
});

/** Send the same message to several subjects in one transaction. */
export const sendBatch = mutation({
  args: {
    subjectRefs: v.array(v.string()),
    title: v.string(),
    body: v.optional(v.string()),
    ttlSeconds: v.optional(v.number()),
    idempotencyKey: v.optional(v.string()),
  },
  returns: v.array(sendReturns),
  handler: async (ctx, { subjectRefs, ...message }) =>
    push.sendBatch(
      ctx,
      subjectRefs.map((subjectRef) => ({ to: { subjectRef }, ...message })),
    ),
});

/** Cancel a message's queued deliveries. */
export const cancel = mutation({
  args: { messageId: v.string() },
  returns: v.object({ cancelled: v.number() }),
  handler: async (ctx, args) => push.cancel(ctx, args.messageId),
});

/** Run the retention sweep now. */
export const prune = mutation({
  args: { partner: v.optional(v.boolean()), batch: v.optional(v.number()) },
  returns: v.object({ deleted: v.number(), more: v.boolean() }),
  handler: async (ctx, { partner: usePartner, ...options }) => (usePartner ? partner.prune(ctx, options) : push.prune(ctx)),
});
