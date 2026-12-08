import { v } from "convex/values";
import { overrides, Push } from "../../src/client/index.js";
import { components, internal } from "./_generated/api.js";

/**
 * Host wiring. Real apps resolve `subjectRef` from their own auth (ctx.auth) inside these wrappers;
 * the example takes it as an argument so tests can drive it.
 */
const apps = {
  ios: { platform: "apns", topic: "com.example.app", environment: "production" },
  "ios-dev": { platform: "apns", topic: "com.example.app", environment: "sandbox" },
  android: { platform: "fcm" },
  web: { platform: "webpush" },
  desktop: { platform: "custom", provider: "webhook" },
} as const;

export const push = new Push(components.push, {
  apps,
  providers: { webhook: { send: internal.actions.webhookSender } },
  onDelivery: internal.internal_mutations.onDelivery,
  maxAttempts: 3,
});

/** Same mount, but with a hook that always throws, to show it cannot undo a delivery record. */
export const pushWithFailingHook = new Push(components.push, {
  apps,
  providers: { webhook: { send: internal.actions.webhookSender } },
  onDelivery: internal.internal_mutations.failingHook,
});

/** The second mount, without custom providers or keys. */
export const partner = new Push(components.pushPartner, { apps, scrubContent: false, retentionMs: 1000 });

export const sendArgs = {
  subjectRef: v.optional(v.string()),
  deviceIds: v.optional(v.array(v.string())),
  title: v.optional(v.string()),
  body: v.optional(v.string()),
  data: v.optional(v.record(v.string(), v.union(v.string(), v.number(), v.boolean()))),
  collapseKey: v.optional(v.string()),
  ttlSeconds: v.optional(v.number()),
  priority: v.optional(v.union(v.literal("high"), v.literal("normal"))),
  badge: v.optional(v.number()),
  sound: v.optional(v.string()),
  category: v.optional(v.string()),
  overrides: v.optional(overrides),
  idempotencyKey: v.optional(v.string()),
  failingHook: v.optional(v.boolean()),
};
export const sendReturns = v.object({ messageId: v.string(), deliveries: v.number(), deduplicated: v.boolean() });
