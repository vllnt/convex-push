import { type Bytes, concat, toBytes, utf8 } from "./codec.js";

/** Record size written in the aes128gcm header. One record is always enough for a push. */
const RECORD_SIZE = 4096;
/** Length of an uncompressed P-256 public point. */
const POINT_LENGTH = 65;

/**
 * HKDF-SHA-256 (RFC 5869).
 * @param secret - Input keying material and salt bytes.
 * @param secret.ikm - Input keying material.
 * @param secret.salt - Salt bytes.
 * @param info - Context info.
 * @param length - Output length in bytes.
 * @returns The derived bytes.
 */
export async function hkdf(
  { ikm, salt }: { ikm: Bytes; salt: Bytes },
  info: Bytes,
  length: number,
): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, [
    "deriveBits",
  ]);
  return toBytes(
    await crypto.subtle.deriveBits(
      { hash: "SHA-256", info, name: "HKDF", salt },
      key,
      length * 8,
    ),
  );
}

/** The sender's ephemeral ECDH key pair. Tests inject the RFC 8291 key; production generates one per message. */
export type SenderKeys = {
  privateKey: CryptoKey;
  publicKey: Bytes;
};

/**
 * Make a fresh ephemeral ECDH key pair.
 * @returns The private key and its raw public point.
 */
export async function generateSenderKeys(): Promise<SenderKeys> {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  return {
    privateKey: pair.privateKey,
    publicKey: toBytes(await crypto.subtle.exportKey("raw", pair.publicKey)),
  };
}

/** Inputs of one Web Push encryption. */
export type EncryptInput = {
  /** The subscription's `auth` secret: 16 bytes. */
  authSecret: Bytes;
  plaintext: Bytes;
  /** Defaults to 16 random bytes. */
  salt?: Bytes;
  /** Defaults to a fresh key pair. */
  senderKeys?: SenderKeys;
  /** The subscription's `p256dh` key: the browser's public point. */
  uaPublic: Bytes;
};

/**
 * The content encryption key and nonce of an aes128gcm record (RFC 8188
 * section 2.2 and 2.3).
 * @param secret - The shared keying material and the record salt.
 * @param secret.ikm - The shared keying material.
 * @param secret.salt - The record salt.
 * @returns The 16-byte key and the 12-byte nonce.
 */
export async function contentKeys(secret: {
  ikm: Bytes;
  salt: Bytes;
}): Promise<{ cek: Bytes; nonce: Bytes }> {
  return {
    cek: await hkdf(secret, utf8("Content-Encoding: aes128gcm\0"), 16),
    nonce: await hkdf(secret, utf8("Content-Encoding: nonce\0"), 12),
  };
}

/**
 * The input keying material both sides share (RFC 8291 section 3.3): ECDH
 * with the browser key, then HKDF with the auth secret.
 * @param input - The subscription keys.
 * @param sender - The sender's ephemeral key pair.
 * @returns 32 bytes of keying material.
 * @throws When the browser key is not a valid P-256 point.
 */
async function sharedKey(
  input: Pick<EncryptInput, "authSecret" | "uaPublic">,
  sender: SenderKeys,
): Promise<Bytes> {
  const uaKey = await crypto.subtle.importKey(
    "raw",
    input.uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = toBytes(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaKey },
      sender.privateKey,
      256,
    ),
  );
  const keyInfo = concat(
    utf8("WebPush: info\0"),
    input.uaPublic,
    sender.publicKey,
  );
  return hkdf({ ikm: ecdhSecret, salt: input.authSecret }, keyInfo, 32);
}

/**
 * Encrypt a push message with the aes128gcm content coding (RFC 8188) as Web
 * Push uses it (RFC 8291): ECDH with the browser key, HKDF with the auth secret,
 * then AES-128-GCM over one record ending in the 0x02 padding delimiter.
 * @param input - Plaintext and subscription keys.
 * @returns The request body: header (salt, record size, sender key) then ciphertext.
 * @throws When the browser key is not a valid P-256 point.
 */
export async function encryptWebPush(input: EncryptInput): Promise<Bytes> {
  const salt = input.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const sender = input.senderKeys ?? (await generateSenderKeys());
  const { cek, nonce } = await contentKeys({
    ikm: await sharedKey(input, sender),
    salt,
  });
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, [
    "encrypt",
  ]);
  const ciphertext = toBytes(
    await crypto.subtle.encrypt(
      { iv: nonce, name: "AES-GCM" },
      aesKey,
      concat(input.plaintext, new Uint8Array([2])),
    ),
  );
  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, RECORD_SIZE);
  return concat(
    salt,
    recordSize,
    new Uint8Array([POINT_LENGTH]),
    sender.publicKey,
    ciphertext,
  );
}
