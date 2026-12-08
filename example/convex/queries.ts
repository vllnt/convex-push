import { v } from "convex/values";
import { deliveryEvent, deviceView, messageStatus, messageSummary } from "../../src/client/index.js";
import { query } from "./_generated/server.js";
import { partner, push } from "./clients.js";

/** A subject's devices, without addresses. */
export const listDevices = query({
  args: {
    subjectRef: v.string(),
    status: v.optional(v.union(v.literal("active"), v.literal("disabled"), v.literal("invalid"))),
    limit: v.optional(v.number()),
    partner: v.optional(v.boolean()),
  },
  returns: v.array(deviceView),
  handler: async (ctx, { partner: usePartner, ...args }) => (usePartner ? partner : push).listDevices(ctx, args),
});

/** One message's delivery status. */
export const status = query({
  args: { messageId: v.string(), partner: v.optional(v.boolean()) },
  returns: v.union(messageStatus, v.null()),
  handler: async (ctx, args) => (args.partner ? partner : push).status(ctx, args.messageId),
});

/** A subject's recent messages, newest first. */
export const listBySubject = query({
  args: { subjectRef: v.string(), limit: v.optional(v.number()) },
  returns: v.array(messageSummary),
  handler: async (ctx, args) => push.listBySubject(ctx, args),
});

/** The delivery events the hook stored. */
export const hookEvents = query({
  args: {},
  returns: v.array(deliveryEvent),
  handler: async (ctx) => {
    const rows = await ctx.db.query("pushEvents").take(100);
    return rows.map(({ _id, _creationTime, ...event }) => event);
  },
});
