import { v } from "convex/values";

import { MAX_DEVICES_PER_MESSAGE, MAX_LIST_LIMIT } from "../shared.js";

import type { Doc } from "./_generated/dataModel.js";
import { internalQuery, query } from "./_generated/server.js";
import { checkRef, fail, toDeviceView } from "./registry.js";
import {
  apnsTarget,
  data,
  type DeliveryView,
  deviceAddress,
  deviceStatus,
  deviceView,
  messageOptions,
  type MessageStatus,
  messageStatus,
  messageSummary,
  overrides,
  platform,
} from "./validators.js";

function checkLimit(value = 20): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIST_LIMIT) {
    fail(
      "INVALID_ARGUMENT",
      `limit must be an integer from 1 to ${String(MAX_LIST_LIMIT)}`,
    );
  }
  return value;
}

function toDeliveryView(delivery: Doc<"deliveries">): DeliveryView {
  const {
    _id,
    attempts,
    deviceId,
    errorCode,
    httpStatus,
    nextAttemptAt,
    platform,
    provider,
    providerMessageId,
    sentAt,
    status,
    updatedAt,
  } = delivery;
  return {
    attempts,
    deliveryId: _id,
    deviceId,
    platform,
    status,
    updatedAt,
    ...(provider === undefined ? {} : { provider }),
    ...(providerMessageId === undefined ? {} : { providerMessageId }),
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
    ...(sentAt === undefined ? {} : { sentAt }),
  };
}

/** The fields `status` and `listBySubject` both return for a message. */
function messageHead(
  message: Doc<"messages">,
): Pick<MessageStatus, "createdAt" | "expiresAt" | "messageId" | "scrubbedAt"> {
  const { _creationTime, _id, expiresAt, scrubbedAt } = message;
  return {
    createdAt: _creationTime,
    expiresAt,
    messageId: _id,
    ...(scrubbedAt === undefined ? {} : { scrubbedAt }),
  };
}

/**
 * What `loadJob` returns for a queued delivery: its target, its message's
 * content and options, and its device's current state.
 */
function toJob(
  delivery: Doc<"deliveries">,
  message: Doc<"messages">,
  device: Doc<"devices"> | null,
) {
  const { _id, apns, attempts, platform, provider, senderHandle, subjectRef } =
    delivery;
  const { body, data, expiresAt, options, overrides, title } = message;
  return {
    attempts,
    data,
    deliveryId: _id,
    device: device ? toJobDevice(device, subjectRef) : null,
    expiresAt,
    messageId: message._id,
    options,
    platform,
    ...(provider === undefined ? {} : { provider }),
    ...(senderHandle === undefined ? {} : { senderHandle }),
    ...(apns === undefined ? {} : { apns }),
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    ...(overrides === undefined ? {} : { overrides }),
  };
}

/**
 * The device state a send checks.
 * @param device - The device row.
 * @param subjectRef - The subject the message was sent to.
 * @returns Its address, status and whether it moved to another subject.
 */
function toJobDevice(device: Doc<"devices">, subjectRef: string) {
  return {
    address: device.address,
    addressHash: device.addressHash,
    reassigned: device.subjectRef !== subjectRef,
    status: device.status,
  };
}

/** A message and the state of each delivery. Never returns title, body, data or device addresses. */
export const status = query({
  args: { messageId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("messages", args.messageId);
    const message = id ? await ctx.db.get("messages", id) : null;
    if (!message) return null;
    const deliveries = await ctx.db
      .query("deliveries")
      .withIndex("by_message", (q) => q.eq("messageId", message._id))
      .take(MAX_DEVICES_PER_MESSAGE);
    return {
      ...messageHead(message),
      deliveries: deliveries.map(toDeliveryView),
    };
  },
  returns: v.union(messageStatus, v.null()),
});

/** A subject's devices, optionally filtered by status. Addresses are never returned. */
export const listDevices = query({
  args: {
    limit: v.optional(v.number()),
    status: v.optional(deviceStatus),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    checkRef("subjectRef", args.subjectRef);
    const limit = checkLimit(args.limit);
    const rows = await ctx.db
      .query("devices")
      .withIndex("by_subject_status", (q) =>
        args.status === undefined
          ? q.eq("subjectRef", args.subjectRef)
          : q.eq("subjectRef", args.subjectRef).eq("status", args.status),
      )
      .take(limit);
    return rows.map(toDeviceView);
  },
  returns: v.array(deviceView),
});

/** A subject's recent messages, newest first, with delivery counts. */
export const listBySubject = query({
  args: { limit: v.optional(v.number()), subjectRef: v.string() },
  handler: async (ctx, args) => {
    checkRef("subjectRef", args.subjectRef);
    const limit = checkLimit(args.limit);
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_subject_created", (q) =>
        q.eq("to.subjectRef", args.subjectRef),
      )
      .order("desc")
      .take(limit);
    return Promise.all(
      messages.map(async (m) => {
        const deliveries = await ctx.db
          .query("deliveries")
          .withIndex("by_message", (q) => q.eq("messageId", m._id))
          .take(MAX_DEVICES_PER_MESSAGE);
        const count = (s: Doc<"deliveries">["status"]): number =>
          deliveries.filter((d) => d.status === s).length;
        return {
          ...messageHead(m),
          failed: count("failed"),
          invalid: count("invalid"),
          queued: count("queued"),
          sent: count("sent"),
        };
      }),
    );
  },
  returns: v.array(messageSummary),
});

/**
 * Everything the send action needs for one queued delivery. Internal: the host
 * cannot call it, and no other function reads content and addresses.
 */
export const loadJob = internalQuery({
  args: { deliveryId: v.id("deliveries") },
  handler: async (ctx, args) => {
    const delivery = await ctx.db.get("deliveries", args.deliveryId);
    if (delivery?.status !== "queued") return null;
    const message = await ctx.db.get("messages", delivery.messageId);
    if (!message) return null;
    const device = await ctx.db.get("devices", delivery.deviceId);
    return toJob(delivery, message, device);
  },
  returns: v.union(
    v.null(),
    v.object({
      apns: v.optional(apnsTarget),
      attempts: v.number(),
      body: v.optional(v.string()),
      data: data,
      deliveryId: v.string(),
      device: v.union(
        v.null(),
        v.object({
          address: deviceAddress,
          addressHash: v.string(),
          reassigned: v.boolean(),
          status: deviceStatus,
        }),
      ),
      expiresAt: v.number(),
      messageId: v.string(),
      options: messageOptions,
      overrides: v.optional(overrides),
      platform: platform,
      provider: v.optional(v.string()),
      senderHandle: v.optional(v.string()),
      title: v.optional(v.string()),
    }),
  ),
});

/** A cached provider token row (ciphertext). Internal. */
export const loadToken = internalQuery({
  args: { audience: v.optional(v.string()), credentialRef: v.string() },
  handler: async (ctx, args) => {
    const row = await ctx.db
      .query("providerTokens")
      .withIndex("by_credential_audience", (q) =>
        q.eq("credentialRef", args.credentialRef).eq("audience", args.audience),
      )
      .first();
    return row
      ? {
          cipher: row.cipher,
          expiresAt: row.expiresAt,
          iv: row.iv,
          refreshAfter: row.refreshAfter,
        }
      : null;
  },
  returns: v.union(
    v.null(),
    v.object({
      cipher: v.bytes(),
      expiresAt: v.number(),
      iv: v.bytes(),
      refreshAfter: v.number(),
    }),
  ),
});
