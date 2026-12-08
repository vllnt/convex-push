import type { FunctionHandle } from "convex/server";

import type { ActionCtx } from "./_generated/server.js";
import { isHandleString } from "./checks.js";
import { sendApns } from "./providers/apns.js";
import { sendFcm } from "./providers/fcm.js";
import { clampDelay } from "./providers/http.js";
import type { PushVariables } from "./providers/keys.js";
import type { PushContent } from "./providers/payload.js";
import type { TokenCache } from "./providers/token_cache.js";
import { sendWebPush } from "./providers/web_push.js";
import type {
  CustomSendArgs,
  DeviceAddress,
  SendResult,
} from "./validators.js";

/** What the send action loads for one queued delivery. */
export type Job = {
  apns?: { environment: "production" | "sandbox"; topic: string };
  attempts: number;
  body?: string;
  data: PushContent["data"];
  deliveryId: string;
  /** `reassigned`: the device moved to another subject after the message was sent. */
  device: null | {
    address: DeviceAddress;
    addressHash: string;
    reassigned: boolean;
    status: "active" | "disabled" | "invalid";
  };
  expiresAt: number;
  messageId: string;
  options: PushContent["options"];
  overrides?: PushContent["overrides"];
  provider?: string;
  senderHandle?: string;
  title?: string;
};

/** Everything a sender needs besides the job. */
export type SenderDeps = {
  cache: TokenCache;
  now: () => number;
  runCustom: (handle: string, args: CustomSendArgs) => Promise<unknown>;
  variables: PushVariables;
};

/**
 * Narrow a stored handle string to an action handle.
 * @param handle - The stored string.
 * @returns Whether it has the function-handle form.
 */
export function isActionHandle(
  handle: string,
): handle is FunctionHandle<"action", CustomSendArgs, unknown> {
  return isHandleString(handle);
}

/**
 * Check what a custom sender returned against the sender contract.
 * @param value - The host action's return value.
 * @returns The result, or `null` when it does not match.
 */
export function parseSendResult(value: unknown): null | SendResult {
  if (typeof value !== "object" || value === null || !("status" in value))
    return null;
  const { status } = value;
  return status === "sent" ||
    status === "retry" ||
    status === "invalid" ||
    status === "failed"
    ? toSendResult(status, value)
    : null;
}

/**
 * Keep the fields of a custom sender's answer that its status allows and that
 * have the right type.
 * @param status - The answer's status.
 * @param value - The answer.
 * @returns The result.
 */
function toSendResult(status: SendResult["status"], value: object): SendResult {
  const code = textField(value, "code");
  const httpStatus = countField(value, "httpStatus");
  const http = httpStatus === undefined ? {} : { httpStatus };
  const coded = { ...(code === undefined ? {} : { code }), ...http };
  switch (status) {
    case "sent":
      return sentResult(value, http);
    case "retry": {
      const delayMs = countField(value, "delayMs");
      return {
        status,
        ...coded,
        ...(delayMs === undefined ? {} : { delayMs: clampDelay(delayMs) }),
      };
    }
    case "invalid": {
      const invalidSince = countField(value, "invalidSince");
      return {
        status,
        ...coded,
        ...(invalidSince === undefined ? {} : { invalidSince }),
      };
    }
    case "failed":
      return { status, ...coded };
  }
}

/**
 * A custom sender's "sent" answer.
 * @param value - The answer.
 * @param http - The checked HTTP status, when there is one.
 * @returns The result.
 */
function sentResult(value: object, http: { httpStatus?: number }): SendResult {
  const providerMessageId = textField(value, "providerMessageId");
  return {
    status: "sent",
    ...(providerMessageId === undefined ? {} : { providerMessageId }),
    ...http,
  };
}

/**
 * A string field of a custom sender's answer.
 * @param value - The answer.
 * @param key - The field.
 * @returns The string, or undefined when the field is missing or not a string.
 */
function textField(value: object, key: string): string | undefined {
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
}

/**
 * A count field of a custom sender's answer.
 * @param value - The answer.
 * @param key - The field.
 * @returns The number, or undefined unless finite and not negative.
 */
function countField(value: object, key: string): number | undefined {
  const field: unknown = Reflect.get(value, key);
  return typeof field === "number" && Number.isFinite(field) && field >= 0
    ? field
    : undefined;
}

async function sendCustom(
  job: Job,
  address: Extract<DeviceAddress, { platform: "custom" }>,
  deps: SenderDeps,
): Promise<SendResult> {
  if (!job.senderHandle)
    return { code: "PROVIDER_NOT_CONFIGURED", status: "failed" };
  let returned: unknown;
  try {
    returned = await deps.runCustom(job.senderHandle, {
      address: address.address,
      provider: address.provider,
      ...(job.title === undefined ? {} : { title: job.title }),
      ...(job.body === undefined ? {} : { body: job.body }),
      attempt: job.attempts + 1,
      data: job.data,
      deliveryId: job.deliveryId,
      messageId: job.messageId,
      options: job.options,
    });
  } catch {
    return { code: "SENDER_ERROR", status: "retry" };
  }
  return (
    parseSendResult(returned) ?? { code: "SENDER_BAD_RESULT", status: "failed" }
  );
}

/**
 * Send one queued delivery with the right sender. Nothing is sent after the
 * message expires, to a device that is no longer active, or to a device that
 * moved to another subject since the message was sent.
 * @param job - The delivery, its message content and its device.
 * @param deps - Env, token cache, clock and the custom-sender runner.
 * @returns The sender result.
 */
export async function runSender(
  job: Job,
  deps: SenderDeps,
): Promise<SendResult> {
  const checked = checkJob(job, deps.now());
  if (!checked.ok) return checked.result;
  const { address } = checked;
  const { apns, expiresAt, messageId } = job;
  const content = toContent(job);
  switch (address.platform) {
    case "apns":
      if (!apns) return { code: "APP_NOT_CONFIGURED", status: "failed" };
      return sendApns(
        { ...apns, content, expiresAt, messageId, token: address.token },
        deps,
      );

    case "fcm":
      return sendFcm({ content, expiresAt, token: address.token }, deps);

    case "webpush":
      return sendWebPush({ ...address, content, expiresAt, messageId }, deps);

    case "custom":
      return sendCustom(job, address, deps);
  }
}

/**
 * Check that a delivery may be sent: not expired, and its device still
 * active and with the same subject.
 * @param job - The delivery.
 * @param now - Current time.
 * @returns The device address, or the failed result.
 */
function checkJob(
  job: Job,
  now: number,
): { address: DeviceAddress; ok: true } | { ok: false; result: SendResult } {
  if (now >= job.expiresAt) return fail("TTL_EXPIRED");
  if (!job.device) return fail("DEVICE_GONE");
  if (job.device.reassigned) return fail("DEVICE_REASSIGNED");
  if (job.device.status !== "active")
    return fail(
      job.device.status === "disabled" ? "DEVICE_DISABLED" : "DEVICE_INVALID",
    );
  return { address: job.device.address, ok: true };
}

/**
 * A failed job check.
 * @param code - The error code.
 * @returns The check result.
 */
function fail(code: string) {
  return { ok: false, result: { code, status: "failed" } } as const;
}

/**
 * The message content of a delivery.
 * @param job - The delivery.
 * @returns The content the providers send.
 */
function toContent(job: Job): PushContent {
  const { body, data, options, overrides, title } = job;
  return {
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    data,
    options,
    ...(overrides === undefined ? {} : { overrides }),
  };
}

/**
 * Wire the sender dependencies to a Convex action context.
 * @param ctx - The action context.
 * @param variables - Component variables.
 * @param cache - Provider-token cache.
 * @returns The dependencies.
 */
export function actionDeps(
  ctx: Pick<ActionCtx, "runAction">,
  variables: PushVariables,
  cache: TokenCache,
): SenderDeps {
  return {
    cache,
    now: () => Date.now(),
    runCustom: async (handle, args) =>
      isActionHandle(handle) ? ctx.runAction(handle, args) : null,
    variables,
  };
}
