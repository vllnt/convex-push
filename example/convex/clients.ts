import { v } from "convex/values";

import { overrides, Push } from "../../src/client/index.js";

import { components, internal } from "./_generated/api.js";

/**
 * Host wiring. Real apps resolve `subjectRef` from their own auth (ctx.auth) inside these wrappers;
 * the example takes it as an argument so tests can drive it.
 */
const apps = {
  android: { platform: "fcm" },
  desktop: { platform: "custom", provider: "webhook" },
  ios: {
    environment: "production",
    platform: "apns",
    topic: "com.example.app",
  },
  "ios-dev": {
    environment: "sandbox",
    platform: "apns",
    topic: "com.example.app",
  },
  web: { platform: "webpush" },
} as const;

export const push: Push = new Push(components.push, {
  apps,
  maxAttempts: 3,
  onDelivery: internal.internal_mutations.onDelivery,
  providers: { webhook: { send: internal.actions.webhookSender } },
});

/** Same mount, but with a hook that always throws, to show it cannot undo a delivery record. */
export const pushWithFailingHook: Push = new Push(components.push, {
  apps,
  onDelivery: internal.internal_mutations.failingHook,
  providers: { webhook: { send: internal.actions.webhookSender } },
});

/** The second mount, without custom providers or keys. */
export const partner: Push = new Push(components.pushPartner, {
  apps,
  retentionMs: 1000,
  scrubContent: false,
});

export const sendArgs = {
  badge: v.optional(v.number()),
  body: v.optional(v.string()),
  category: v.optional(v.string()),
  collapseKey: v.optional(v.string()),
  data: v.optional(
    v.record(v.string(), v.union(v.string(), v.number(), v.boolean())),
  ),
  deviceIds: v.optional(v.array(v.string())),
  failingHook: v.optional(v.boolean()),
  idempotencyKey: v.optional(v.string()),
  overrides: v.optional(overrides),
  priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
  sound: v.optional(v.string()),
  subjectRef: v.optional(v.string()),
  title: v.optional(v.string()),
  ttlSeconds: v.optional(v.number()),
};
export const sendReturns = v.object({
  deduplicated: v.boolean(),
  deliveries: v.number(),
  messageId: v.string(),
});
