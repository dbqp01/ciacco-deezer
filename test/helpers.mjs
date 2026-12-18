import { Blowfish } from "../src/vendor/egoroof-blowfish.mjs";
import { deriveBlowfishKey, stripeConstants } from "../src/crypto.mjs";

export const BLOCK = stripeConstants.blockBytes;
export const STRIPE = stripeConstants.stripeBytes;
export const IV = Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]);

export function encryptStripeData(plain, trackId = "3135556") {
  const key = deriveBlowfishKey(trackId);
  const output = Buffer.from(plain);
  for (
    let stripeStart = 0;
    stripeStart < output.length;
    stripeStart += STRIPE
  ) {
    const blockEnd = Math.min(stripeStart + BLOCK, output.length);
    if (blockEnd - stripeStart < BLOCK) break;
    const cipher = new Blowfish(key, Blowfish.MODE.CBC, Blowfish.PADDING.NULL);
    cipher.setIv(IV);
    const encrypted = cipher.encode(
      output.subarray(stripeStart, blockEnd),
    );
    Buffer.from(encrypted).copy(output, stripeStart);
  }
  return output;
}

export function pattern(length) {
  const output = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 1) {
    output[index] = (index * 31 + 17) & 0xff;
  }
  return output;
}
