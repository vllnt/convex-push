import {
  deriveCacheKey,
  open,
  seal,
  type Sealed,
} from "../crypto/token_seal.js";
import type { SendResult } from "../validators.js";

/** A freshly minted provider token and when to stop using it. */
export type Minted =
  | { expiresAt: number; ok: true; refreshAfter: number; token: string }
  | { ok: false; result: SendResult };

/** A token from the cache, or the sender result to return when none can be had. */
export type TokenRead =
  { ok: false; result: SendResult } | { ok: true; token: string };

/** A stored cache row, as the storage callbacks see it. */
export type StoredToken = {
  expiresAt: number;
  refreshAfter: number;
} & Sealed;

/** Which cached token: a credential fingerprint, plus the push service origin for VAPID. */
export type TokenSlot = {
  audience?: string;
  credentialRef: string;
};

/** Storage the cache runs on. The action wires these to internal queries and mutations. */
export type TokenStorage = {
  drop(slot: TokenSlot): Promise<void>;
  load(slot: TokenSlot): Promise<null | StoredToken>;
  /** Store a minted token. Keeps a fresher row written by a concurrent sender and returns the row that won. */
  store(
    slot: TokenSlot,
    row: StoredToken & { mintedAt: number },
  ): Promise<Sealed>;
};

/** The shared provider-token cache used by every built-in sender. */
export type TokenCache = {
  drop(slot: TokenSlot): Promise<void>;
  get(
    slot: TokenSlot,
    secret: string,
    mint: () => Promise<Minted>,
  ): Promise<TokenRead>;
};

function aadFor(slot: TokenSlot): string {
  return `${slot.credentialRef}|${slot.audience ?? ""}`;
}

/**
 * Build the cache. Tokens are stored encrypted under a key derived from the
 * long-lived private key; a stored token is reused until `refreshAfter`. When
 * a refresh fails, a stored token that has not expired is still used. A stored
 * row that cannot be opened is dropped before minting, so it cannot win the
 * store and force a new token on every send.
 * @param storage - Load, store and drop callbacks.
 * @param now - Clock.
 * @returns The cache.
 */
export function createTokenCache(
  storage: TokenStorage,
  now: () => number,
): TokenCache {
  return {
    drop: (slot) => storage.drop(slot),
    async get(slot, secret, mint) {
      const key = await deriveCacheKey(secret, slot.credentialRef);
      const aad = aadFor(slot);
      const row = await storage.load(slot);
      const live = row !== null && now() < row.expiresAt;
      const cached = live ? await open(key, row, aad) : null;
      if (cached && row && now() < row.refreshAfter)
        return { ok: true, token: cached };
      if (live && !cached) await storage.drop(slot);
      const minted = await mint();
      if (!minted.ok) return cached ? { ok: true, token: cached } : minted;
      const sealed = await seal(key, minted.token, aad);
      const winner = await storage.store(slot, {
        ...sealed,
        expiresAt: minted.expiresAt,
        mintedAt: now(),
        refreshAfter: minted.refreshAfter,
      });
      const opened = await open(key, winner, aad);
      return { ok: true, token: opened ?? minted.token };
    },
  };
}
