import { createDecipheriv, createHash } from "node:crypto";
import { Transform } from "node:stream";
import { Blowfish } from "./vendor/egoroof-blowfish.mjs";

const STREAM_SECRET = "g4el58wc0zvf9na1";
const BLOCK_BYTES = 2048;
const STRIPE_BYTES = BLOCK_BYTES * 3;
const IV = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);
const EMPTY = Buffer.alloc(0);

function nativeBlowfishAvailable() {
  try {
    const decipher = createDecipheriv("bf-cbc", Buffer.alloc(16), IV);
    decipher.setAutoPadding(false);
    decipher.update(Buffer.alloc(8));
    decipher.final();
    return true;
  } catch {
    return false;
  }
}

const USE_NATIVE_BLOWFISH = nativeBlowfishAvailable();

export function deriveBlowfishKey(trackId) {
  const digest = createHash("md5")
    .update(String(trackId), "ascii")
    .digest("hex");
  const secret = Buffer.from(STREAM_SECRET, "latin1");
  if (secret.length < 16) {
    throw new Error("Deezer stream secret is shorter than 16 bytes");
  }
  const key = Buffer.allocUnsafe(16);
  for (let index = 0; index < 16; index += 1) {
    key[index] =
      digest.charCodeAt(index) ^
      digest.charCodeAt(index + 16) ^
      secret[index];
  }
  return key;
}

export function createBlockDecryptor(key) {
  if (USE_NATIVE_BLOWFISH) {
    return (block) => {
      const decipher = createDecipheriv("bf-cbc", key, IV);
      decipher.setAutoPadding(false);
      return Buffer.concat([decipher.update(block), decipher.final()]);
    };
  }

  const cipher = new Blowfish(key, Blowfish.MODE.CBC, Blowfish.PADDING.NULL);
  cipher.setIv(IV);
  return (block) => Buffer.from(cipher._decodeCBC(new Uint8Array(block)));
}

export function decryptStripeBuffer(data, key, startOffset = 0, encrypted = true) {
  const input = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!encrypted || input.length < BLOCK_BYTES) {
    return Buffer.from(input);
  }

  const output = Buffer.allocUnsafe(input.length);
  let inputOffset = 0;
  let outputOffset = 0;
  let blockIndex = Math.floor(startOffset / BLOCK_BYTES);
  const decryptBlock = createBlockDecryptor(key);

  while (inputOffset + BLOCK_BYTES <= input.length) {
    const block = input.subarray(inputOffset, inputOffset + BLOCK_BYTES);
    const decoded = blockIndex % 3 === 0 ? decryptBlock(block) : block;
    decoded.copy(output, outputOffset);
    inputOffset += BLOCK_BYTES;
    outputOffset += BLOCK_BYTES;
    blockIndex += 1;
  }

  if (inputOffset < input.length) {
    input.copy(output, outputOffset, inputOffset);
  }
  return output;
}

class StripeDecryptTransform extends Transform {
  constructor(key, startOffset, encrypted) {
    super();
    this.decryptBlock = encrypted ? createBlockDecryptor(key) : null;
    this.pending = EMPTY;
    this.blockIndex = Math.floor(startOffset / BLOCK_BYTES);
  }

  _transform(chunk, _encoding, callback) {
    try {
      const data = this.pending.length
        ? Buffer.concat([this.pending, chunk])
        : chunk;
      const usable = data.length - (data.length % BLOCK_BYTES);
      const output = Buffer.allocUnsafe(usable);

      for (let offset = 0, writable = 0; offset < usable; offset += BLOCK_BYTES) {
        const block = data.subarray(offset, offset + BLOCK_BYTES);
        const decoded =
          this.decryptBlock && this.blockIndex % 3 === 0
            ? this.decryptBlock(block)
            : block;
        decoded.copy(output, writable);
        writable += BLOCK_BYTES;
        this.blockIndex += 1;
      }

      this.pending =
        usable === data.length
          ? EMPTY
          : Buffer.from(data.subarray(usable));
      if (output.length > 0) {
        this.push(output);
      }
      callback();
    } catch (error) {
      callback(error);
    }
  }

  _flush(callback) {
    if (this.pending.length > 0) {
      this.push(this.pending);
      this.pending = EMPTY;
    }
    callback();
  }
}

export function createStripeDecryptTransform(
  trackId,
  startOffset = 0,
  encrypted = true,
) {
  if (!Number.isSafeInteger(startOffset) || startOffset % BLOCK_BYTES !== 0) {
    throw new Error("Stripe decryption requires a 2048-byte aligned offset");
  }
  return new StripeDecryptTransform(
    deriveBlowfishKey(trackId),
    startOffset,
    encrypted,
  );
}

export function alignStripeRange(start, end, totalLength) {
  const alignedStart = Math.floor(start / STRIPE_BYTES) * STRIPE_BYTES;
  const alignedEnd = Math.min(
    totalLength - 1,
    end === null
      ? totalLength - 1
      : Math.ceil((end + 1) / STRIPE_BYTES) * STRIPE_BYTES - 1,
  );
  return { alignedStart, alignedEnd };
}

export const stripeConstants = {
  blockBytes: BLOCK_BYTES,
  stripeBytes: STRIPE_BYTES,
};
