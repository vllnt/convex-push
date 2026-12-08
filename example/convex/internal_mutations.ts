import { v } from "convex/values";

import { deliveryEvent } from "../../src/client/index.js";

import { internalMutation } from "./_generated/server.js";

/** The delivery hook: a host would forward this to telemetry or fall back to email. */
export const onDelivery = internalMutation({
  args: deliveryEvent,
  handler: async (ctx, event) => {
    await ctx.db.insert("pushEvents", event);
    return null;
  },
  returns: v.null(),
});

/** Test-only: a delivery hook that always throws. */
export const failingHook = internalMutation({
  args: deliveryEvent,
  handler: () => Promise.reject(new Error("hook failed")),
  returns: v.null(),
});
