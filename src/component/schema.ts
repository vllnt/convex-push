import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

import {
  apnsTarget,
  data,
  deliveryStatus,
  deviceAddress,
  deviceStatus,
  messageOptions,
  overrides,
  platform,
} from "./validators.js";

/** The component's four tables. */
export default defineSchema({
  /** One row per device per message. What the status query reads. */
  deliveries: defineTable({
    apns: v.optional(apnsTarget),
    attempts: v.number(),
    deviceId: v.id("devices"),
    errorCode: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    messageId: v.id("messages"),
    nextAttemptAt: v.optional(v.number()),
    platform: platform,
    provider: v.optional(v.string()),
    providerMessageId: v.optional(v.string()),
    senderHandle: v.optional(v.string()),
    sentAt: v.optional(v.number()),
    status: deliveryStatus,
    /** The device's subject when the message was sent; a device that moved since is not sent to. */
    subjectRef: v.string(),
    updatedAt: v.number(),
  }).index("by_message", ["messageId"]),

  /** One row per app install: the device registry. */
  devices: defineTable({
    address: deviceAddress,
    addressHash: v.string(),
    appRef: v.string(),
    installRef: v.optional(v.string()),
    invalidCode: v.optional(v.string()),
    lastSeenAt: v.number(),
    locale: v.optional(v.string()),
    status: deviceStatus,
    subjectRef: v.string(),
  })
    .index("by_address_hash", ["addressHash"])
    .index("by_subject_status", ["subjectRef", "status"])
    .index("by_install", ["installRef", "appRef"])
    .index("by_status_seen", ["status", "lastSeenAt"]),

  /** One logical notification to one subject or to named devices. */
  messages: defineTable({
    body: v.optional(v.string()),
    data: data,
    expiresAt: v.number(),
    idempotencyKey: v.optional(v.string()),
    maxAttempts: v.number(),
    onDeliveryHandle: v.optional(v.string()),
    options: messageOptions,
    overrides: v.optional(overrides),
    scrub: v.boolean(),
    scrubbedAt: v.optional(v.number()),
    title: v.optional(v.string()),
    to: v.union(
      v.object({ subjectRef: v.string() }),
      v.object({ deviceIds: v.array(v.id("devices")) }),
    ),
  })
    .index("by_idempotency_key", ["idempotencyKey"])
    .index("by_subject_created", ["to.subjectRef"]),

  /** Shared cache of short-lived provider tokens. Ciphertext only. */
  providerTokens: defineTable({
    audience: v.optional(v.string()),
    cipher: v.bytes(),
    credentialRef: v.string(),
    expiresAt: v.number(),
    iv: v.bytes(),
    mintedAt: v.number(),
    refreshAfter: v.number(),
  }).index("by_credential_audience", ["credentialRef", "audience"]),
});
