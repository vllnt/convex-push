import { RETRY_BASE_DELAY_MS } from "../../shared.js";
import { importSigningKey, signJwt } from "../crypto/jwt.js";
import type { SendResult } from "../validators.js";

import {
  parseRetryAfter,
  type ProviderAnswer,
  providerFetch,
  readJson,
} from "./http.js";
import { type FcmKey, type ProviderDeps, readFcm } from "./keys.js";
import {
  buildFcmMessage,
  isJsonObject,
  type JsonObject,
  type PushContent,
  remainingTtlSeconds,
} from "./payload.js";
import type { Minted } from "./token_cache.js";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
/**
 * Google access tokens live 3600 seconds. Reuse for 50 minutes, or for the
 * lifetime less 10 minutes (at least half of it) when Google grants less.
 */
const FCM_TOKEN_REUSE_MS = 3_000_000;
const FCM_TOKEN_MARGIN_MS = 600_000;

/** One FCM delivery. */
export type FcmJob = {
  content: PushContent;
  expiresAt: number;
  token: string;
};

/**
 * Sign the RS256 assertion Google exchanges for an access token.
 * @param key - Service-account key.
 * @param now - Clock.
 * @returns The signed assertion, or undefined when the private key is bad.
 */
async function signGoogleAssertion(
  key: FcmKey,
  now: () => number,
): Promise<string | undefined> {
  const signingKey = await importSigningKey(key.privateKey, "RS256");
  if (!signingKey) return undefined;
  const issuedAt = Math.floor(now() / 1000);
  return signJwt(
    {
      claims: Object.fromEntries<number | string>([
        ["iss", key.clientEmail],
        ["scope", FCM_SCOPE],
        ["aud", key.tokenUri],
        ["iat", issuedAt],
        ["exp", issuedAt + 3600],
      ]),
      header: {},
    },
    signingKey,
    "RS256",
  );
}

/**
 * Exchange a signed RS256 assertion for a Google OAuth access token.
 * @param key - Service-account key.
 * @param now - Clock.
 * @returns The token, or the sender result to return.
 */
export async function mintGoogleToken(
  key: FcmKey,
  now: () => number,
): Promise<Minted> {
  const assertion = await signGoogleAssertion(key, now);
  if (assertion === undefined)
    return {
      ok: false,
      result: { code: "CREDENTIALS_INVALID", status: "failed" },
    };
  const http = await providerFetch(key.tokenUri, {
    body: new URLSearchParams([
      ["grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      ["assertion", assertion],
    ]).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  if (!http.ok) return { ok: false, result: http.result };
  return readGoogleToken(
    http.response.status,
    await readJson(http.response),
    now,
  );
}

/**
 * Map Google's token-endpoint answer to a minted token or the sender result to return.
 * @param status - HTTP status.
 * @param body - Parsed JSON body.
 * @param now - Clock.
 * @returns The token, or the sender result to return.
 */
function readGoogleToken(
  status: number,
  body: unknown,
  now: () => number,
): Minted {
  if (
    status === 200 &&
    isJsonObject(body) &&
    typeof body.access_token === "string"
  )
    return googleToken(body.access_token, body.expires_in, now());
  const unavailable = status === 429 || status >= 500;
  return {
    ok: false,
    result: {
      code: unavailable ? "TOKEN_EXCHANGE_UNAVAILABLE" : "CREDENTIALS_INVALID",
      httpStatus: status,
      status: unavailable ? "retry" : "failed",
    },
  };
}

/**
 * A minted Google access token with its reuse and expiry times.
 * @param token - The access token.
 * @param expiresIn - The answer's `expires_in` in seconds; one hour when absent.
 * @param minted - When the token was minted.
 * @returns The minted token.
 */
function googleToken(
  token: string,
  expiresIn: unknown,
  minted: number,
): Minted {
  const lifetimeMs =
    typeof expiresIn === "number" ? expiresIn * 1000 : 3_600_000;
  return {
    expiresAt: minted + lifetimeMs,
    ok: true,
    refreshAfter:
      minted +
      Math.min(
        FCM_TOKEN_REUSE_MS,
        Math.max(lifetimeMs - FCM_TOKEN_MARGIN_MS, lifetimeMs / 2),
      ),
    token,
  };
}

function fcmErrorCode(
  body: unknown,
  status: number,
): { code: string; tokenField: boolean } {
  const error =
    isJsonObject(body) && isJsonObject(body.error) ? body.error : {};
  const details = Array.isArray(error.details)
    ? error.details.filter(isJsonObject)
    : [];
  const fcmDetail = details.find(
    (d: JsonObject) => typeof d.errorCode === "string",
  );
  const fallback =
    typeof error.status === "string" ? error.status : `HTTP_${String(status)}`;
  const code =
    typeof fcmDetail?.errorCode === "string" ? fcmDetail.errorCode : fallback;
  const tokenField = details.some(
    (d: JsonObject) =>
      Array.isArray(d.fieldViolations) &&
      d.fieldViolations.some(
        (f: unknown) => isJsonObject(f) && f.field === "message.token",
      ),
  );
  return { code, tokenField };
}

/**
 * Map an FCM HTTP v1 response to a sender result.
 * @param answer - HTTP status, headers and parsed JSON body.
 * @param now - Clock.
 * @returns The result. A 401 is a retry; the caller drops the cached token.
 */
export function classifyFcm(answer: ProviderAnswer, now: number): SendResult {
  const { body, status } = answer;
  if (status === 200) {
    const name =
      isJsonObject(body) && typeof body.name === "string"
        ? body.name
        : undefined;
    return {
      status: "sent",
      ...(name === undefined ? {} : { providerMessageId: name }),
      httpStatus: 200,
    };
  }
  const { code, tokenField } = fcmErrorCode(body, status);
  if (
    code === "UNREGISTERED" ||
    (status === 400 && code === "INVALID_ARGUMENT" && tokenField)
  ) {
    return { code, httpStatus: status, status: "invalid" };
  }
  return classifyFcmError(answer, code, now);
}

/** An FCM error answer that does not mean a dead token: retry or fail. */
function classifyFcmError(
  { headers, status }: ProviderAnswer,
  code: string,
  now: number,
): SendResult {
  if (status === 401) return { code, httpStatus: status, status: "retry" };
  const delayMs = parseRetryAfter(headers.get("retry-after"), now);
  if (status === 429) {
    return {
      code,
      delayMs: delayMs ?? RETRY_BASE_DELAY_MS,
      httpStatus: status,
      status: "retry",
    };
  }
  if (status >= 500) {
    return {
      code,
      httpStatus: status,
      status: "retry",
      ...(delayMs === undefined ? {} : { delayMs }),
    };
  }
  return { code, httpStatus: status, status: "failed" };
}

/**
 * The FCM HTTP v1 send request for one delivery.
 * @param job - The delivery.
 * @param accessToken - Google OAuth access token.
 * @param now - Current time.
 * @returns The fetch request.
 */
function fcmRequest(
  job: FcmJob,
  accessToken: string,
  now: number,
): RequestInit {
  const ttlSeconds = remainingTtlSeconds(job, now);
  return {
    body: JSON.stringify({
      message: buildFcmMessage(job.content, job.token, ttlSeconds),
    }),
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
    },
    method: "POST",
  };
}

/**
 * Send one FCM HTTP v1 message to one registration token.
 * @param job - The delivery.
 * @param deps - Component variables with the service-account key, provider-token cache and clock.
 * @returns The sender result.
 */
export async function sendFcm(
  job: FcmJob,
  { cache, now, variables }: ProviderDeps,
): Promise<SendResult> {
  const key = await readFcm(variables);
  if (!key.ok) return { code: key.code, status: "failed" };
  const slot = { credentialRef: key.value.credentialRef };
  const access = await cache.get(slot, key.value.privateKey, () =>
    mintGoogleToken(key.value, now),
  );
  if (!access.ok) return access.result;
  const http = await providerFetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(key.value.projectId)}/messages:send`,
    fcmRequest(job, access.token, now()),
  );
  if (!http.ok) return http.result;
  const { headers, status } = http.response;
  const result = classifyFcm(
    { body: await readJson(http.response), headers, status },
    now(),
  );
  if (result.httpStatus === 401) await cache.drop(slot);
  return result;
}
