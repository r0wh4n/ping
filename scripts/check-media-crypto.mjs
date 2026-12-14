// Self-check for DM media E2E. Run: node --experimental-strip-types scripts/check-media-crypto.mjs
// Fails loudly if the two sides of a DM derive different file keys, if a third
// person can open a file, or if a tampered file opens.
import assert from "node:assert/strict";
import { newKeyPair, toB64, mediaKey, sealMedia, openMediaUrl } from "../src/lib/crypto.ts";

const alice = newKeyPair();
const bob = newKeyPair();
const mallory = newKeyPair();

// Storage hands the file back with the type it was uploaded under.
const served = async (blob) =>
  `data:${blob.type};base64,${Buffer.from(await blob.arrayBuffer()).toString("base64")}`;

const photo = new Blob([crypto.getRandomValues(new Uint8Array(4096))], { type: "image/jpeg" });
const plain = new Uint8Array(await photo.arrayBuffer());

// 1. Alice seals with her key for Bob; Bob opens with his key for Alice.
const aliceKey = await mediaKey(toB64(bob.pub), alice.sec);
const bobKey = await mediaKey(toB64(alice.pub), bob.sec);
const sealed = await sealMedia(photo, aliceKey);
const sealedBytes = new Uint8Array(await sealed.arrayBuffer());
assert.equal(sealed.type, "image/jpeg", "sealed file lost its type");
assert.equal(sealedBytes.length, plain.length + 28, "expected 12-byte IV + 16-byte tag");
assert.notDeepEqual(sealedBytes.slice(12, 12 + 64), plain.slice(0, 64), "file was not encrypted");

const opened = await openMediaUrl(await served(sealed), bobKey);
assert.ok(opened, "Bob could not open Alice's photo");
assert.equal(opened.type, "image/jpeg", "opened file lost its type");
assert.deepEqual(new Uint8Array(await opened.arrayBuffer()), plain, "Bob got different bytes");

// 2. Alice can open her own upload (her side of the thread renders it too).
assert.ok(await openMediaUrl(await served(sealed), aliceKey), "Alice could not open her own photo");

// 3. Mallory, holding Alice's public key, cannot open it.
const malloryKey = await mediaKey(toB64(alice.pub), mallory.sec);
assert.equal(await openMediaUrl(await served(sealed), malloryKey), null, "an outsider opened the photo");

// 4. One flipped bit and it does not open.
const tampered = sealedBytes.slice();
tampered[100] ^= 1;
assert.equal(
  await openMediaUrl(await served(new Blob([tampered], { type: "image/jpeg" })), bobKey),
  null,
  "a tampered file opened"
);

// 5. Same photo sealed twice gives different bytes (fresh IV each time).
const again = new Uint8Array(await (await sealMedia(photo, aliceKey)).arrayBuffer());
assert.notDeepEqual(again, sealedBytes, "two seals of one file were identical");

console.log("media crypto ok");
