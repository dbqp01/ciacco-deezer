import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import {
  alignStripeRange,
  createStripeDecryptTransform,
  decryptStripeBuffer,
  deriveBlowfishKey,
} from "../src/crypto.mjs";
import { BLOCK, STRIPE, encryptStripeData, pattern } from "./helpers.mjs";

test("deriveBlowfishKey matches the published Deezer key derivation", () => {
  assert.equal(
    deriveBlowfishKey("3135556").toString("hex"),
    "6c6c666b39662c37652575603c643439",
  );
});

test("BF_CBC_STRIPE decrypts only the first 2048-byte block of each 6144-byte stripe", () => {
  const plain = pattern(STRIPE * 2 + BLOCK + 333);
  const encrypted = encryptStripeData(plain);
  const decoded = decryptStripeBuffer(
    encrypted,
    deriveBlowfishKey("3135556"),
    0,
    true,
  );
  assert.deepEqual(decoded, plain);
});

test("decryption preserves all bytes including zero suffixes", () => {
  const plain = Buffer.alloc(BLOCK, 0x5a);
  plain.fill(0, BLOCK - 16);
  const encrypted = encryptStripeData(plain);
  const decoded = decryptStripeBuffer(
    encrypted,
    deriveBlowfishKey("3135556"),
    0,
    true,
  );
  assert.equal(decoded.length, BLOCK);
  assert.deepEqual(decoded, plain);
});

test("streaming decryption is independent of upstream chunk boundaries", async () => {
  const plain = pattern(STRIPE * 3 + 97);
  const encrypted = encryptStripeData(plain);
  const chunks = [];
  for (let offset = 0; offset < encrypted.length; offset += 777) {
    chunks.push(encrypted.subarray(offset, offset + 777));
  }
  const source = Readable.from(chunks).pipe(
    createStripeDecryptTransform("3135556", 0, true),
  );
  const decoded = [];
  for await (const chunk of source) decoded.push(chunk);
  assert.deepEqual(Buffer.concat(decoded), plain);
});

test("decryption starting at a later stripe returns the aligned slice", async () => {
  const plain = pattern(STRIPE * 4);
  const encrypted = encryptStripeData(plain);
  const alignedStart = STRIPE * 2;
  const alignedEnd = STRIPE * 3 - 1;
  const source = Readable.from([
    encrypted.subarray(alignedStart, alignedEnd + 1),
  ]).pipe(createStripeDecryptTransform("3135556", alignedStart, true));
  const decoded = [];
  for await (const chunk of source) decoded.push(chunk);
  assert.deepEqual(Buffer.concat(decoded), plain.subarray(alignedStart, alignedEnd + 1));
});

test("alignStripeRange covers encrypted blocks without leaking past the file", () => {
  assert.deepEqual(alignStripeRange(10, 3000, 20_000), {
    alignedStart: 0,
    alignedEnd: STRIPE - 1,
  });
  assert.deepEqual(alignStripeRange(STRIPE + 10, STRIPE + 5000, 10_000), {
    alignedStart: STRIPE,
    alignedEnd: Math.min(9999, STRIPE * 2 - 1),
  });
  assert.deepEqual(alignStripeRange(9000, null, 10_000), {
    alignedStart: STRIPE,
    alignedEnd: 9999,
  });
});
