import { APNS_SERVER_ERROR_DELAY_MS } from "../../shared.js";
import { importSigningKey, signJwt } from "../crypto/jwt.js";
import type { SendResult } from "../validators.js";

import {
  parseRetryAfter,
  type ProviderAnswer,
  providerFetch,
  readJson,
} from "./http.js";
import { type ApnsKey, type ProviderDeps, readApns } from "./keys.js";
import {
  buildApnsPayload,
  isJsonObject,
  isSilent,
  type PushContent,
} from "./payload.js";
import type { Minted } from "./token_cache.js";

/** Apple's documented token lifetime is 60 minutes, with no replacement within 20. Reuse for 45. */
const APNS_TOKEN_REUSE_MS = 2_700_000;
const APNS_TOKEN_LIFETIME_MS = 3_600_000;

/** Apple reasons that mean the device address is dead. */
const DEAD_REASONS = new Set([
  "BadDeviceToken",
  "DeviceTokenNotForTopic",
  "ExpiredToken",
  "Unregistered",
]);

/** One APNs delivery. */
export type ApnsJob = {
  content: PushContent;
  environment: "production" | "sandbox";
  expiresAt: number;
  messageId: string;
  token: string;
  topic: string;
};

/**
 * The Apple host for an environment.
 * @param environment - production or sandbox.
 * @returns The host name.
 */
export function apnsHost(environment: "production" | "sandbox"): string {
  return environment === "production"
    ? "api.push.apple.com"
    : "api.sandbox.push.apple.com";
}

/**
 * Build the request headers. Silent pushes use push type `background` at priority 5, as Apple requires.
 * The default collapse id is the message id, so a duplicate send replaces the original.
 * @param job - The delivery.
 * @param jwt - The provider token.
 * @returns Header map.
 */
export function apnsHeaders(job: ApnsJob, jwt: string): Record<string, string> {
  const silent = isSilent(job.content);
  const ttl = job.content.options.ttlSeconds;
  return {
    "apns-collapse-id": job.content.options.collapseKey ?? job.messageId,
    "apns-expiration":
      ttl === 0 ? "0" : String(Math.floor(job.expiresAt / 1000)),
    "apns-priority":
      !silent && job.content.options.priority === "high" ? "10" : "5",
    "apns-push-type": silent ? "background" : "alert",
    "apns-topic": job.topic,
    authorization: `bearer ${jwt}`,
    "content-type": "application/json",
  };
}

/**
 * Map an APNs response to a sender result.
 * @param answer - HTTP status, headers and parsed JSON body (`{ reason, timestamp? }` on errors).
 * @param now - Clock.
 * @returns The result. `ExpiredProviderToken` is a retry; the caller drops the cached token.
 */
export function classifyApns(answer: ProviderAnswer, now: number): SendResult {
  const { body, headers, status } = answer;
  if (status === 200) {
    const providerMessageId = headers.get("apns-id");
    return {
      status: "sent",
      ...(providerMessageId === null ? {} : { providerMessageId }),
      httpStatus: 200,
    };
  }
  const reason =
    isJsonObject(body) && typeof body.reason === "string"
      ? body.reason
      : `HTTP_${String(status)}`;
  if ((status === 400 || status === 410) && DEAD_REASONS.has(reason)) {
    const timestamp =
      isJsonObject(body) && typeof body.timestamp === "number"
        ? body.timestamp
        : undefined;
    return {
      code: reason,
      httpStatus: status,
      status: "invalid",
      ...(timestamp === undefined ? {} : { invalidSince: timestamp }),
    };
  }
  return classifyApnsError(answer, reason, now);
}

/** An APNs error answer that does not mean a dead device: retry or fail. */
function classifyApnsError(
  { headers, status }: ProviderAnswer,
  reason: string,
  now: number,
): SendResult {
  if (status === 403 && reason === "ExpiredProviderToken")
    return { code: reason, httpStatus: status, status: "retry" };
  const delayMs = parseRetryAfter(headers.get("retry-after"), now);
  if (status === 429) {
    return {
      code: reason,
      httpStatus: status,
      status: "retry",
      ...(delayMs === undefined ? {} : { delayMs }),
    };
  }
  if (status >= 500) {
    return {
      code: reason,
      delayMs: delayMs ?? APNS_SERVER_ERROR_DELAY_MS,
      httpStatus: status,
      status: "retry",
    };
  }
  return { code: reason, httpStatus: status, status: "failed" };
}

/**
 * Send one APNs notification over HTTP/2 with plain fetch.
 * @param job - The delivery.
 * @param deps - Component variables with the Apple key, provider-token cache and clock.
 * @returns The sender result.
 */
export async function sendApns(
  job: ApnsJob,
  { cache, now, variables }: ProviderDeps,
): Promise<SendResult> {
  const key = await readApns(variables, job.environment);
  if (!key.ok) return { code: key.code, status: "failed" };
  const slot = { credentialRef: key.value.credentialRef };
  const jwt = await cache.get(slot, key.value.pemText, async () =>
    mintApnsToken(key.value, now),
  );
  if (!jwt.ok) return jwt.result;
  const http = await providerFetch(
    `https://${apnsHost(job.environment)}/3/device/${encodeURIComponent(job.token)}`,
    {
      body: JSON.stringify(buildApnsPayload(job.content)),
      headers: apnsHeaders(job, jwt.token),
      method: "POST",
    },
  );
  if (!http.ok) return http.result;
  const { headers, status } = http.response;
  const result = classifyApns(
    { body: await readJson(http.response), headers, status },
    now(),
  );
  if (result.status === "retry" && result.code === "ExpiredProviderToken")
    await cache.drop(slot);
  return result;
}

/** Sign a fresh provider token with the Apple key. */
async function mintApnsToken(key: ApnsKey, now: () => number): Promise<Minted> {
  const signingKey = await importSigningKey(key.pemText, "ES256");
  if (!signingKey)
    return {
      ok: false,
      result: { code: "CREDENTIALS_INVALID", status: "failed" },
    };
  const issuedAt = now();
  const token = await signJwt(
    {
      claims: Object.fromEntries<number | string>([
        ["iss", key.teamId],
        ["iat", Math.floor(issuedAt / 1000)],
      ]),
      header: { kid: key.keyId },
    },
    signingKey,
    "ES256",
  );
  return {
    expiresAt: issuedAt + APNS_TOKEN_LIFETIME_MS,
    ok: true,
    refreshAfter: issuedAt + APNS_TOKEN_REUSE_MS,
    token,
  };
}
