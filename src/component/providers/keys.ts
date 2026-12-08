import type { env as environment } from "../_generated/server.js";
import { sha256Hex } from "../crypto/codec.js";

import { isJsonObject } from "./payload.js";
import type { TokenCache } from "./token_cache.js";

/** The component's environment variables, as bound at mount. Every one is optional. */
export type PushVariables = Partial<
  Omit<typeof environment, "CONVEX_CLOUD_URL" | "CONVEX_SITE_URL">
>;

/** What a built-in provider's sender needs besides the job: keys, token cache and clock. */
export type ProviderDeps = {
  cache: TokenCache;
  now: () => number;
  variables: PushVariables;
};

/** Apple token-auth key for one environment. */
export type ApnsKey = {
  credentialRef: string;
  keyId: string;
  pemText: string;
  teamId: string;
};

/** The fields of a Google service-account key file this package uses. */
export type FcmKey = {
  clientEmail: string;
  credentialRef: string;
  privateKey: string;
  projectId: string;
  tokenUri: string;
};

/** VAPID key pair and contact. */
export type VapidKey = {
  credentialRef: string;
  privateKey: string;
  publicKey: string;
  subject: string;
};

/** Result of reading one provider's keys. */
export type KeyRead<T> =
  | { code: "CREDENTIALS_INVALID" | "PROVIDER_NOT_CONFIGURED"; ok: false }
  | { ok: true; value: T };

const GOOGLE_TOKEN_URI = "https://oauth2.googleapis.com/token";

/** Variable names of the main and the sandbox-only Apple key. */
const APNS_MAIN_VARS = { id: "APNS_KEY_ID", pem: "APNS_KEY_P8" } as const;
const APNS_SANDBOX_VARS = {
  id: "APNS_SANDBOX_KEY_ID",
  pem: "APNS_SANDBOX_KEY_P8",
} as const;

/**
 * Whether a provider has its keys set at all. Cheap, used at fan-out.
 * @param variables - Component variables.
 * @param platform - A built-in platform.
 * @returns Whether every required variable is present.
 */
export function isConfigured(
  variables: PushVariables,
  platform: "apns" | "fcm" | "webpush",
): boolean {
  if (platform === "apns") {
    const main = Boolean(variables.APNS_KEY_P8 && variables.APNS_KEY_ID);
    const sandbox = Boolean(
      variables.APNS_SANDBOX_KEY_P8 && variables.APNS_SANDBOX_KEY_ID,
    );
    return Boolean(variables.APNS_TEAM_ID) && (main || sandbox);
  }
  if (platform === "fcm") return Boolean(variables.FCM_SERVICE_ACCOUNT_JSON);
  return Boolean(
    variables.VAPID_PUBLIC_KEY &&
    variables.VAPID_PRIVATE_KEY &&
    variables.VAPID_SUBJECT,
  );
}

/**
 * Read the Apple key for one environment. The sandbox pair is used for sandbox
 * when set; otherwise the main key signs for both hosts.
 * @param variables - Component variables.
 * @param environment - Which Apple host the delivery targets.
 * @returns The key, or why the key is unusable.
 */
export async function readApns(
  variables: PushVariables,
  environment: "production" | "sandbox",
): Promise<KeyRead<ApnsKey>> {
  const useSandboxKey =
    environment === "sandbox" &&
    Boolean(variables.APNS_SANDBOX_KEY_P8 && variables.APNS_SANDBOX_KEY_ID);
  const names = useSandboxKey ? APNS_SANDBOX_VARS : APNS_MAIN_VARS;
  const pemText = variables[names.pem];
  const keyId = variables[names.id];
  const teamId = variables.APNS_TEAM_ID;
  if (!pemText || !keyId || !teamId)
    return { code: "PROVIDER_NOT_CONFIGURED", ok: false };
  const credentialRef = await sha256Hex(`apns:${teamId}:${keyId}`);
  return { ok: true, value: { credentialRef, keyId, pemText, teamId } };
}

function stringField(
  object: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = object[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Read the Google service-account key.
 * @param variables - Component variables.
 * @returns The key, or why the key is unusable.
 */
export async function readFcm(
  variables: PushVariables,
): Promise<KeyRead<FcmKey>> {
  if (!variables.FCM_SERVICE_ACCOUNT_JSON)
    return { code: "PROVIDER_NOT_CONFIGURED", ok: false };
  const parsed = parseJson(variables.FCM_SERVICE_ACCOUNT_JSON);
  if (!isJsonObject(parsed)) return { code: "CREDENTIALS_INVALID", ok: false };
  const projectId = stringField(parsed, "project_id");
  const clientEmail = stringField(parsed, "client_email");
  const privateKey = stringField(parsed, "private_key");
  if (!projectId || !clientEmail || !privateKey) {
    return { code: "CREDENTIALS_INVALID", ok: false };
  }
  const keyId = stringField(parsed, "private_key_id") ?? "";
  const credentialRef = await sha256Hex(`fcm:${clientEmail}:${keyId}`);
  return {
    ok: true,
    value: {
      clientEmail,
      credentialRef,
      privateKey,
      projectId,
      tokenUri: GOOGLE_TOKEN_URI,
    },
  };
}

/**
 * Read the VAPID key pair.
 * @param variables - Component variables.
 * @returns The key, or why the key is unusable.
 */
export async function readVapid(
  variables: PushVariables,
): Promise<KeyRead<VapidKey>> {
  const {
    VAPID_PRIVATE_KEY: privateKey,
    VAPID_PUBLIC_KEY: publicKey,
    VAPID_SUBJECT: subject,
  } = variables;
  if (!publicKey || !privateKey || !subject)
    return { code: "PROVIDER_NOT_CONFIGURED", ok: false };
  if (!subject.startsWith("mailto:") && !subject.startsWith("https:")) {
    return { code: "CREDENTIALS_INVALID", ok: false };
  }
  const credentialRef = await sha256Hex(`vapid:${publicKey}`);
  return { ok: true, value: { credentialRef, privateKey, publicKey, subject } };
}
