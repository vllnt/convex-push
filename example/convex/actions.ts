import {
  customSendArgs,
  type SendResult,
  sendResult,
} from "../../src/client/index.js";

import { internalAction } from "./_generated/server.js";

/**
 * A custom provider: POST the notification as JSON to an https webhook address
 * (for example a desktop agent). The component keeps the queue, retries and
 * dead-address cleanup; this action only sends one notification.
 */
export const webhookSender = internalAction({
  args: customSendArgs,
  handler: async (_ctx, args): Promise<SendResult> => {
    const response = await fetch(args.address, {
      // Pairs keep the field order of the README's webhook body.
      body: JSON.stringify(
        Object.fromEntries([
          ["title", args.title],
          ["body", args.body],
          ["data", args.data],
        ]),
      ),
      headers: {
        "content-type": "application/json",
        "idempotency-key": args.deliveryId,
      },
      method: "POST",
    });
    return toSendResult(response);
  },
  returns: sendResult,
});

/**
 * Map the webhook's answer to a sender result.
 * @param response - The webhook's HTTP response.
 * @returns The sender result.
 */
function toSendResult(response: Response): SendResult {
  const { headers, ok, status } = response;
  const providerMessageId = headers.get("x-message-id");
  if (ok)
    return {
      status: "sent",
      ...(providerMessageId === null ? {} : { providerMessageId }),
      httpStatus: status,
    };
  if (status === 404 || status === 410)
    return { code: "GONE", httpStatus: status, status: "invalid" };
  return {
    code: String(status),
    httpStatus: status,
    status: status === 429 || status >= 500 ? "retry" : "failed",
  };
}
