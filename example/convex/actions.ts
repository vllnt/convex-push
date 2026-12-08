import { customSendArgs, type SendResult, sendResult } from "../../src/client/index.js";
import { internalAction } from "./_generated/server.js";

/**
 * A custom provider: POST the notification as JSON to an https webhook address
 * (for example a desktop agent). The component keeps the queue, retries and
 * dead-address cleanup; this action only sends one notification.
 */
export const webhookSender = internalAction({
  args: customSendArgs,
  returns: sendResult,
  handler: async (_ctx, args): Promise<SendResult> => {
    const res = await fetch(args.address, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": args.deliveryId },
      body: JSON.stringify({ title: args.title, body: args.body, data: args.data }),
    });
    const providerMessageId = res.headers.get("x-message-id");
    if (res.ok) return { status: "sent", ...(providerMessageId === null ? {} : { providerMessageId }), httpStatus: res.status };
    if (res.status === 404 || res.status === 410) return { status: "invalid", code: "GONE", httpStatus: res.status };
    if (res.status === 429 || res.status >= 500) return { status: "retry", code: String(res.status), httpStatus: res.status };
    return { status: "failed", code: String(res.status), httpStatus: res.status };
  },
});
