// Client-side E2E crypto for 1:1 DMs.
// - Identity = a Curve25519 box keypair per user.
// - The secret key is encrypted with a key derived from the login PASSWORD
//   (PBKDF2) and stored server-side, so any device with the password can
//   recover it. The server only ever sees ciphertext.
// - Messages use nacl.box (sender secret + recipient public) — authenticated
//   encryption with a per-message nonce.
import nacl from "tweetnacl";
import util from "tweetnacl-util";

const { encodeBase64, decodeBase64, encodeUTF8, decodeUTF8 } = util;

export type Identity = { pub: Uint8Array; sec: Uint8Array };

const PBKDF2_ITERS = 200_000;

// ── password → 32-byte symmetric key (wraps the secret key) ──
export async function deriveKey(password: string, saltB64: string): Promise<Uint8Array> {
  // Copy into fresh ArrayBuffer-backed arrays to satisfy crypto.subtle's BufferSource typing.
  const salt = new Uint8Array(decodeBase64(saltB64));
  const pw = new Uint8Array(new TextEncoder().encode(password));
  const base = await crypto.subtle.importKey("raw", pw, "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERS, hash: "SHA-256" },
    base,
    256
  );
  return new Uint8Array(bits);
}

export const newSaltB64 = () => encodeBase64(nacl.randomBytes(16));
export const newKeyPair = (): Identity => {
  const kp = nacl.box.keyPair();
  return { pub: kp.publicKey, sec: kp.secretKey };
};
export const pubFromSecret = (sec: Uint8Array) => nacl.box.keyPair.fromSecretKey(sec).publicKey;

// ── secretbox: wrap/unwrap the secret key with the password-derived key ──
export function sealSecret(secretKey: Uint8Array, symKey: Uint8Array): string {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const box = nacl.secretbox(secretKey, nonce, symKey);
  return `${encodeBase64(nonce)}:${encodeBase64(box)}`;
}
export function openSecret(payload: string, symKey: Uint8Array): Uint8Array | null {
  const [n, b] = payload.split(":");
  if (!n || !b) return null;
  try {
    return nacl.secretbox.open(decodeBase64(b), decodeBase64(n), symKey);
  } catch {
    return null; // not base64 — treat as undecryptable, never throw at a caller
  }
}

// ── box: encrypt/decrypt a 1:1 message body ──
export function encryptFor(text: string, theirPubB64: string, mySecret: Uint8Array): string {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const box = nacl.box(decodeUTF8(text), nonce, decodeBase64(theirPubB64), mySecret);
  return `${encodeBase64(nonce)}:${encodeBase64(box)}`;
}
export function decryptFrom(payload: string, theirPubB64: string, mySecret: Uint8Array): string | null {
  const [n, b] = payload.split(":");
  if (!n || !b) return null;
  try {
    const open = nacl.box.open(decodeBase64(b), decodeBase64(n), decodeBase64(theirPubB64), mySecret);
    return open ? encodeUTF8(open) : null;
  } catch {
    // Payload was not base64 (e.g. a peer with no keys sent this in the clear).
    // Callers fall back on null; throwing here would drop the message entirely.
    return null;
  }
}

// ── box for files: DM photos, videos and voice notes ──
// AES-GCM through WebCrypto: native speed and off the main thread, which a
// 50 MB video needs. The key is the same pair secret as DM text (box.before is
// identical from either side), run through HKDF so the two ciphers never share
// a key. Stored file = 12-byte IV ‖ ciphertext+tag.
// ponytail: random IVs under one key per pair, safe to ~4 billion files per pair.
export async function mediaKey(theirPubB64: string, mySecret: Uint8Array): Promise<CryptoKey> {
  const shared = new Uint8Array(nacl.box.before(decodeBase64(theirPubB64), mySecret));
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("ping dm media v1") },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function sealMedia(file: Blob, key: CryptoKey): Promise<Blob> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const box = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, await file.arrayBuffer());
  return new Blob([iv, box], { type: file.type });
}

/** Download a sealed file and open it. Null when it can't be fetched or opened with this key. */
export async function openMediaUrl(url: string, key: CryptoKey): Promise<Blob | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, key, buf.slice(12));
    // Storage serves the type it was uploaded with, which is the original's.
    return new Blob([plain], { type: r.headers.get("content-type") ?? "" });
  } catch {
    return null;
  }
}

export const toB64 = encodeBase64;
export const fromB64 = decodeBase64;

// ── ephemeral session key for "Live" (zero-trace) chats ──
// Both sides exchange fresh ephemeral public keys and derive the same shared
// key; it lives only in memory for the session and is discarded on exit.
export const sharedKey = (theirEphPubB64: string, myEphSec: Uint8Array): Uint8Array =>
  nacl.box.before(decodeBase64(theirEphPubB64), myEphSec);

export function sealLive(text: string, shared: Uint8Array): string {
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  return `${encodeBase64(nonce)}:${encodeBase64(nacl.box.after(decodeUTF8(text), nonce, shared))}`;
}
export function openLive(payload: string, shared: Uint8Array): string | null {
  const [n, b] = payload.split(":");
  if (!n || !b) return null;
  try {
    const open = nacl.box.open.after(decodeBase64(b), decodeBase64(n), shared);
    return open ? encodeUTF8(open) : null;
  } catch {
    return null;
  }
}

// ── in-memory identity singleton + localStorage cache (per user) ──
let current: Identity | null = null;
const cacheKey = (uid: string) => `ping_id_${uid}`;

export function setIdentity(id: Identity | null) {
  current = id;
}
export function getIdentity(): Identity | null {
  return current;
}
export function cacheIdentity(uid: string, id: Identity) {
  current = id;
  try {
    localStorage.setItem(cacheKey(uid), JSON.stringify({ pub: encodeBase64(id.pub), sec: encodeBase64(id.sec) }));
  } catch {
    /* storage blocked */
  }
}
export function loadCachedIdentity(uid: string): Identity | null {
  try {
    const raw = localStorage.getItem(cacheKey(uid));
    if (!raw) return null;
    const { pub, sec } = JSON.parse(raw);
    current = { pub: decodeBase64(pub), sec: decodeBase64(sec) };
    return current;
  } catch {
    return null;
  }
}
export function clearIdentity(uid?: string) {
  current = null;
  try {
    if (uid) localStorage.removeItem(cacheKey(uid));
  } catch {
    /* ignore */
  }
}

// ── group E2E ──
// A group has one random 32-byte symmetric key. Message bodies are sealed with
// it (secretbox, same envelope as everything else: "nonce:ciphertext"). The key
// itself is handed to each member by sealing it to their box public key, so the
// server only ever holds ciphertext — same trust story as 1:1 DMs.
//
// The key is versioned by an "epoch". When a member leaves, the group mints the
// next epoch and seals it only to who is left, so the departed member's copy
// cannot read anything sent afterwards. Bodies carry their epoch in the envelope
// ("<epoch>:<nonce>:<ciphertext>") so old history stays readable with old keys.
export const newGroupKey = (): Uint8Array => nacl.randomBytes(nacl.secretbox.keyLength);

// Bodies written before epochs existed are plain "<nonce>:<ciphertext>".
export const LEGACY_EPOCH = 1;
export function epochOf(payload: string): number {
  const parts = payload.split(":");
  if (parts.length < 3) return LEGACY_EPOCH;
  const n = Number(parts[0]);
  return Number.isInteger(n) && n > 0 ? n : LEGACY_EPOCH;
}

/** Seal the group key to one member (their pub, my secret). */
export const sealGroupKeyFor = (groupKey: Uint8Array, theirPubB64: string, mySecret: Uint8Array): string =>
  encryptFor(encodeBase64(groupKey), theirPubB64, mySecret);

/** Open a sealed group key using the sealer's public key. */
export function openGroupKey(sealed: string, senderPubB64: string, mySecret: Uint8Array): Uint8Array | null {
  const b64 = decryptFrom(sealed, senderPubB64, mySecret);
  return b64 ? decodeBase64(b64) : null;
}

export const encryptGroup = (text: string, groupKey: Uint8Array, epoch: number): string =>
  `${epoch}:${sealSecret(decodeUTF8(text), groupKey)}`;

/** Decrypt a body with the key for its own epoch. Null when that key is missing. */
export function decryptGroup(payload: string, groupKey: Uint8Array | null | undefined): string | null {
  if (!groupKey) return null;
  const parts = payload.split(":");
  const body = parts.length >= 3 ? parts.slice(1).join(":") : payload;
  const open = openSecret(body, groupKey);
  return open ? encodeUTF8(open) : null;
}
