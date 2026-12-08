/** Throwaway keys and helpers for tests. Every key is generated at run time; none is committed. */
import {
  base64UrlEncode,
  concat,
  toBytes,
  utf8,
} from "../component/crypto/codec.js";
import { contentKeys, hkdf } from "../component/crypto/web_push_crypto.js";
import { isJsonObject } from "../component/providers/payload.js";

function pem(der: ArrayBuffer): string {
  const b64 = btoa(String.fromCodePoint(...new Uint8Array(der)));
  return `-----BEGIN PRIVATE KEY-----\n${b64.replaceAll(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`;
}

/** A generated P-256 key pair: PKCS#8 PEM, plus the public key to verify with. */
export type EcKeys = {
  pem: string;
  publicKey: CryptoKey;
};

/** A fresh P-256 signing key as an Apple-style .p8 PEM, plus its public key. */
export async function generateP8(): Promise<EcKeys> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  return {
    pem: pem(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    publicKey: pair.publicKey,
  };
}

/** A fresh RSA-2048 key as a service-account style PEM, plus its public key. */
export async function generateRsa(): Promise<EcKeys> {
  const pair = await crypto.subtle.generateKey(
    {
      hash: "SHA-256",
      modulusLength: 2048,
      name: "RSASSA-PKCS1-v1_5",
      publicExponent: new Uint8Array([1, 0, 1]),
    },
    true,
    ["sign", "verify"],
  );
  return {
    pem: pem(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    publicKey: pair.publicKey,
  };
}

/** A fresh VAPID key pair in the raw base64url form web-push tooling prints. */
export async function generateVapid(): Promise<{
  privateKey: string;
  publicKey: string;
  verifyKey: CryptoKey;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    privateKey: jwk.d ?? "",
    publicKey: base64UrlEncode(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
    verifyKey: pair.publicKey,
  };
}

/** A fake browser subscription whose private key the test keeps, to decrypt what was sent. */
export async function generateSubscription(): Promise<{
  auth: string;
  authRaw: Uint8Array<ArrayBuffer>;
  p256dh: string;
  privateKey: CryptoKey;
  publicRaw: Uint8Array<ArrayBuffer>;
}> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const publicRaw = toBytes(
    await crypto.subtle.exportKey("raw", pair.publicKey),
  );
  const authRaw = crypto.getRandomValues(new Uint8Array(16));
  return {
    auth: base64UrlEncode(authRaw),
    authRaw,
    p256dh: base64UrlEncode(publicRaw),
    privateKey: pair.privateKey,
    publicRaw,
  };
}

/** A browser's push subscription keys, raw. */
type BrowserKeys = {
  authRaw: Uint8Array<ArrayBuffer>;
  privateKey: CryptoKey;
  publicRaw: Uint8Array<ArrayBuffer>;
};

/**
 * The input keying material, derived on the browser side (RFC 8291 section 3.3).
 * @param senderPublic - The sender's raw public point from the body header.
 * @param sub - The browser's keys.
 * @returns 32 bytes of keying material.
 */
async function browserSharedKey(
  senderPublic: Uint8Array<ArrayBuffer>,
  sub: BrowserKeys,
): Promise<Uint8Array<ArrayBuffer>> {
  const senderKey = await crypto.subtle.importKey(
    "raw",
    senderPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdh = toBytes(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: senderKey },
      sub.privateKey,
      256,
    ),
  );
  return hkdf(
    { ikm: ecdh, salt: sub.authRaw },
    concat(utf8("WebPush: info\0"), sub.publicRaw, senderPublic),
    32,
  );
}

/** Decrypt an aes128gcm Web Push body as the browser would (RFC 8291). */
export async function decryptWebPush(
  body: Uint8Array,
  sub: BrowserKeys,
): Promise<string> {
  const salt = toBytes(body.slice(0, 16));
  const idLength = body[20] ?? 0;
  const senderPublic = toBytes(body.slice(21, 21 + idLength));
  const ciphertext = toBytes(body.slice(21 + idLength));
  const { cek, nonce } = await contentKeys({
    ikm: await browserSharedKey(senderPublic, sub),
    salt,
  });
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
    "decrypt",
  ]);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt(
      { iv: nonce, name: "AES-GCM" },
      key,
      ciphertext,
    ),
  );
  if (plain.at(-1) !== 2) throw new Error("missing padding delimiter");
  return new TextDecoder().decode(plain.slice(0, -1));
}

/**
 * Decode one base64url JWS part to a binary string.
 * @param part - The part.
 * @returns One character per byte.
 */
function base64UrlText(part: string): string {
  return atob(
    part
      .replaceAll("-", "+")
      .replaceAll("_", "/")
      .padEnd(Math.ceil(part.length / 4) * 4, "="),
  );
}

/**
 * Decode a JWS header or claims part.
 * @param part - The part.
 * @returns The JSON object.
 */
function decodeJwtPart(part: string): Record<string, unknown> {
  const value: unknown = JSON.parse(base64UrlText(part));
  if (!isJsonObject(value)) throw new Error("not a JSON object");
  return value;
}

/** Verify a compact JWS against a public key and return its decoded header and claims. */
export async function verifyJwt(
  jwt: string,
  key: CryptoKey,
): Promise<{
  claims: Record<string, unknown>;
  header: Record<string, unknown>;
  valid: boolean;
}> {
  const [h = "", c = "", s = ""] = jwt.split(".");
  const sig = Uint8Array.from(base64UrlText(s), (ch) => ch.codePointAt(0) ?? 0);
  const algorithm =
    key.algorithm.name === "ECDSA"
      ? { hash: "SHA-256", name: "ECDSA" }
      : { name: "RSASSA-PKCS1-v1_5" };
  const valid = await crypto.subtle.verify(
    algorithm,
    key,
    sig,
    utf8(`${h}.${c}`),
  );
  return { claims: decodeJwtPart(c), header: decodeJwtPart(h), valid };
}

/** A recorded HTTP response for the fetch stub. */
export function reply(
  status: number,
  body: unknown = "",
  headers: Record<string, string> = {},
): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    headers,
    status,
  });
}
