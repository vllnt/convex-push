import { base64Decode, sha256Base64Url, utf8 } from "../crypto/codec.js";
import { importRawP256PrivateKey, signJwt } from "../crypto/jwt.js";
import { encryptWebPush } from "../crypto/web_push_crypto.js";
import type { SendResult } from "../validators.js";

import { parseRetryAfter, providerFetch } from "./http.js";
import { type ProviderDeps, readVapid, type VapidKey } from "./keys.js";
import {
  buildWebPushPayload,
  type PushContent,
  remainingTtlSeconds,
} from "./payload.js";
import type { Minted } from "./token_cache.js";

/** A VAPID JWT may live 24 hours. Sign for 24 hours minus a minute, reuse for 12 hours. */
const VAPID_LIFETIME_MS = 86_340_000;
const VAPID_REUSE_MS = 43_200_000;

/** One Web Push delivery. */
export type WebPushJob = {
  auth: string;
  content: PushContent;
  endpoint: string;
  expiresAt: number;
  messageId: string;
  p256dh: string;
};

/**
 * The Topic header: the collapse key (or the message id) hashed to 32 URL-safe
 * characters, the most Web Push allows.
 * @param job - The delivery.
 * @returns The header value.
 */
export async function webPushTopic(
  job: Pick<WebPushJob, "content" | "messageId">,
): Promise<string> {
  const digest = await sha256Base64Url(
    job.content.options.collapseKey ?? job.messageId,
  );
  return digest.slice(0, 32);
}

/**
 * Map a push service response to a sender result. 401 and 403 mean the push
 * service refused the VAPID token: the sender drops it and the retry signs a
 * new one.
 * @param status - HTTP status.
 * @param headers - Response headers.
 * @param now - Clock.
 * @returns The result.
 */
export function classifyWebPush(
  status: number,
  headers: Headers,
  now: number,
): SendResult {
  if (status >= 200 && status < 300) {
    const providerMessageId = headers.get("location");
    return {
      status: "sent",
      ...(providerMessageId === null ? {} : { providerMessageId }),
      httpStatus: status,
    };
  }
  return classifyWebPushError(status, headers, now);
}

/** A push service error answer: invalid, retry or fail. */
function classifyWebPushError(
  status: number,
  headers: Headers,
  now: number,
): SendResult {
  if (status === 404 || status === 410)
    return {
      code: status === 404 ? "NOT_FOUND" : "GONE",
      httpStatus: status,
      status: "invalid",
    };
  if (status === 401 || status === 403 || status === 429 || status >= 500) {
    const delayMs = parseRetryAfter(headers.get("retry-after"), now);
    return {
      code: `HTTP_${String(status)}`,
      httpStatus: status,
      status: "retry",
      ...(delayMs === undefined ? {} : { delayMs }),
    };
  }
  return {
    code: status === 413 ? "PAYLOAD_TOO_LARGE" : `HTTP_${String(status)}`,
    httpStatus: status,
    status: "failed",
  };
}

/**
 * Sign a VAPID JWT for one push service origin.
 * @param key - VAPID keys and subject.
 * @param audience - Push service origin.
 * @param now - Clock.
 * @returns The token, or the sender result to return.
 */
async function mintVapidToken(
  key: VapidKey,
  audience: string,
  now: () => number,
): Promise<Minted> {
  const signingKey = await importRawP256PrivateKey(
    key.privateKey,
    key.publicKey,
    "sign",
  );
  if (!signingKey)
    return {
      ok: false,
      result: { code: "CREDENTIALS_INVALID", status: "failed" },
    };
  const issuedAt = now();
  const expiresAt = issuedAt + VAPID_LIFETIME_MS;
  const claims = {
    aud: audience,
    exp: Math.floor(expiresAt / 1000),
    sub: key.subject,
  };
  const token = await signJwt({ claims, header: {} }, signingKey, "ES256");
  return {
    expiresAt,
    ok: true,
    refreshAfter: issuedAt + VAPID_REUSE_MS,
    token,
  };
}

/**
 * Encrypt the payload for the subscription's keys (RFC 8291).
 * @param job - The delivery.
 * @returns The encrypted body, or undefined when the subscription keys are bad.
 */
async function encryptForSubscription(
  job: WebPushJob,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const uaPublic = base64Decode(job.p256dh);
  const authSecret = base64Decode(job.auth);
  if (!uaPublic || !authSecret) return undefined;
  try {
    return await encryptWebPush({
      authSecret,
      plaintext: utf8(JSON.stringify(buildWebPushPayload(job.content))),
      uaPublic,
    });
  } catch {
    return undefined;
  }
}

/**
 * The request headers for one Web Push delivery.
 * @param job - The delivery.
 * @param authorization - The VAPID authorization header.
 * @param now - Current time.
 * @returns The headers.
 */
async function webPushHeaders(
  job: WebPushJob,
  authorization: string,
  now: number,
): Promise<Record<string, string>> {
  const ttl = remainingTtlSeconds(job, now);
  return {
    authorization,
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    topic: await webPushTopic(job),
    ttl: String(ttl),
    urgency: job.content.options.priority === "high" ? "high" : "normal",
  };
}

/**
 * Encrypt and send one Web Push message, signed with VAPID (RFC 8292).
 * @param job - The delivery.
 * @param deps - Component variables with the VAPID keys, provider-token cache (one VAPID JWT per push service origin) and clock.
 * @returns The sender result.
 */
export async function sendWebPush(
  job: WebPushJob,
  { cache, now, variables }: ProviderDeps,
): Promise<SendResult> {
  const key = await readVapid(variables);
  if (!key.ok) return { code: key.code, status: "failed" };
  const audience = new URL(job.endpoint).origin;
  const slot = { audience, credentialRef: key.value.credentialRef };
  const jwt = await cache.get(slot, key.value.privateKey, () =>
    mintVapidToken(key.value, audience, now),
  );
  if (!jwt.ok) return jwt.result;
  const body = await encryptForSubscription(job);
  if (!body) return { code: "BAD_SUBSCRIPTION_KEYS", status: "invalid" };
  const http = await providerFetch(job.endpoint, {
    body,
    headers: await webPushHeaders(
      job,
      `vapid t=${jwt.token}, k=${key.value.publicKey}`,
      now(),
    ),
    method: "POST",
  });
  if (!http.ok) return http.result;
  const { headers, status } = http.response;
  if (status === 401 || status === 403) await cache.drop(slot);
  return classifyWebPush(status, headers, now());
}
