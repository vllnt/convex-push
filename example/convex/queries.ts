import { v } from "convex/values";

import {
  deliveryEvent,
  deviceView,
  messageStatus,
  messageSummary,
} from "../../src/client/index.js";

import { query } from "./_generated/server.js";
import { partner, push } from "./clients.js";

/** A subject's devices, without addresses. */
export const listDevices = query({
  args: {
    limit: v.optional(v.number()),
    partner: v.optional(v.boolean()),
    status: v.optional(
      v.union(v.literal("active"), v.literal("disabled"), v.literal("invalid")),
    ),
    subjectRef: v.string(),
  },
  handler: async (ctx, { partner: usePartner, ...args }) =>
    (usePartner ? partner : push).listDevices(ctx, args),
  returns: v.array(deviceView),
});

/** One message's delivery status. */
export const status = query({
  args: { messageId: v.string(), partner: v.optional(v.boolean()) },
  handler: async (ctx, args) =>
    (args.partner ? partner : push).status(ctx, args.messageId),
  returns: v.union(messageStatus, v.null()),
});

/** A subject's recent messages, newest first. */
export const listBySubject = query({
  args: { limit: v.optional(v.number()), subjectRef: v.string() },
  handler: async (ctx, args) => push.listBySubject(ctx, args),
  returns: v.array(messageSummary),
});

/** The delivery events the hook stored. */
export const hookEvents = query({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("pushEvents").take(100);
    return rows.map(({ _creationTime, _id, ...event }) => event);
  },
  returns: v.array(deliveryEvent),
});
