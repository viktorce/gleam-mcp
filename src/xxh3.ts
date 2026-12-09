/**
 * Pure TypeScript XXH3-64 (seed = 0) implementation matching `xxhash-rust`
 * used by Gleam for `build/packages/<pkg>.config_fingerprint`.
 * Covers all length tiers: 0, 1..3, 4..8, 9..16, 17..128, 129..240, and >240 bytes.
 */

const MASK32 = 0xffffffffn;
const MASK64 = 0xffffffffffffffffn;

const PRIME32_1 = 0x9e3779b1n;
const PRIME32_2 = 0x85ebca77n;
const PRIME32_3 = 0xc2b2ae3dn;

const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;

const PRIME_MX1 = 0x165667919e3779f9n;
const PRIME_MX2 = 0x9fb21c651e98df25n;

const DEFAULT_SECRET = Buffer.from([
  0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7, 0x21, 0xad, 0x1c,
  0xde, 0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40, 0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f,
  0xcb, 0x79, 0xe6, 0x4e, 0xcc, 0xc0, 0xe5, 0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21,
  0xb8, 0x08, 0x46, 0x74, 0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c,
  0x3c, 0x28, 0x52, 0xbb, 0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53, 0x2e, 0xa3,
  0x71, 0x64, 0x48, 0x97, 0xa2, 0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef, 0x46, 0xa9, 0xde, 0xac, 0xd8,
  0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c, 0x34, 0x3f, 0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d,
  0x8a, 0x51, 0xe0, 0x4b, 0xcd, 0xb4, 0x59, 0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64,
  0xea, 0xc5, 0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3, 0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63, 0xeb,
  0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3, 0x16, 0x55, 0x26, 0x29, 0xd4, 0x68, 0x9e,
  0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f, 0xf8, 0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce,
  0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16, 0x04, 0x28, 0xaf, 0xd7, 0xfb, 0xca, 0xbb, 0x4b, 0x40, 0x7e,
]);

const INIT_ACC = [
  PRIME32_3,
  PRIME64_1,
  PRIME64_2,
  PRIME64_3,
  PRIME64_4,
  PRIME32_2,
  PRIME64_5,
  PRIME32_1,
] as const;

function swap64(x: bigint): bigint {
  return (
    ((x & 0x00000000000000ffn) << 56n) |
    ((x & 0x000000000000ff00n) << 40n) |
    ((x & 0x0000000000ff0000n) << 24n) |
    ((x & 0x00000000ff000000n) << 8n) |
    ((x & 0x000000ff00000000n) >> 8n) |
    ((x & 0x0000ff0000000000n) >> 24n) |
    ((x & 0x00ff000000000000n) >> 40n) |
    ((x & 0xff00000000000000n) >> 56n)
  );
}

function rotl64(x: bigint, r: bigint): bigint {
  return ((x << r) | (x >> (64n - r))) & MASK64;
}

function mul128Fold64(lhs: bigint, rhs: bigint): bigint {
  const product = lhs * rhs;
  return (product & MASK64) ^ (product >> 64n);
}

function xxh64Avalanche(h: bigint): bigint {
  let x = h & MASK64;
  x ^= x >> 33n;
  x = (x * PRIME64_2) & MASK64;
  x ^= x >> 29n;
  x = (x * PRIME64_3) & MASK64;
  x ^= x >> 32n;
  return x;
}

function xxh3Avalanche(h: bigint): bigint {
  let x = h & MASK64;
  x ^= x >> 37n;
  x = (x * PRIME_MX1) & MASK64;
  x ^= x >> 32n;
  return x;
}

function rrmxmx(h: bigint, len: bigint): bigint {
  let x = (h ^ rotl64(h, 49n) ^ rotl64(h, 24n)) & MASK64;
  x = (x * PRIME_MX2) & MASK64;
  x ^= (x >> 35n) + len;
  x = (x * PRIME_MX2) & MASK64;
  return (x ^ (x >> 28n)) & MASK64;
}

function mix16B(input: Buffer, inputOff: number, secretOff: number): bigint {
  const lo = input.readBigUInt64LE(inputOff) ^ DEFAULT_SECRET.readBigUInt64LE(secretOff);
  const hi = input.readBigUInt64LE(inputOff + 8) ^ DEFAULT_SECRET.readBigUInt64LE(secretOff + 8);
  return mul128Fold64(lo, hi);
}

function mix2Accs(acc0: bigint, acc1: bigint, secretOff: number): bigint {
  return mul128Fold64(
    acc0 ^ DEFAULT_SECRET.readBigUInt64LE(secretOff),
    acc1 ^ DEFAULT_SECRET.readBigUInt64LE(secretOff + 8),
  );
}

function accumulate512(acc: bigint[], input: Buffer, inputOff: number, secretOff: number): void {
  for (let i = 0; i < 8; i++) {
    const dataVal = input.readBigUInt64LE(inputOff + i * 8);
    const dataKey = dataVal ^ DEFAULT_SECRET.readBigUInt64LE(secretOff + i * 8);
    acc[i ^ 1] = (acc[i ^ 1]! + dataVal) & MASK64;
    acc[i] = (acc[i]! + ((dataKey & MASK32) * (dataKey >> 32n))) & MASK64;
  }
}

function scrambleAcc(acc: bigint[], secretOff: number): void {
  for (let i = 0; i < 8; i++) {
    let v = acc[i]!;
    v ^= v >> 47n;
    v ^= DEFAULT_SECRET.readBigUInt64LE(secretOff + i * 8);
    acc[i] = (v * PRIME32_1) & MASK64;
  }
}

export function xxh3_64(input: Buffer): bigint {
  const len = input.length;

  if (len === 0) {
    return xxh64Avalanche(
      DEFAULT_SECRET.readBigUInt64LE(56) ^ DEFAULT_SECRET.readBigUInt64LE(64),
    );
  }

  if (len <= 3) {
    const c1 = input[0]!;
    const c2 = input[len >> 1]!;
    const c3 = input[len - 1]!;
    const combined =
      (BigInt(c1) << 16n) | (BigInt(c2) << 24n) | BigInt(c3) | (BigInt(len) << 8n);
    const bitflip =
      BigInt(DEFAULT_SECRET.readUInt32LE(0) ^ DEFAULT_SECRET.readUInt32LE(4)) & MASK32;
    return xxh64Avalanche(bitflip ^ combined);
  }

  if (len <= 8) {
    const input1 = BigInt(input.readUInt32LE(0));
    const input2 = BigInt(input.readUInt32LE(len - 4));
    const bitflip =
      (DEFAULT_SECRET.readBigUInt64LE(8) ^ DEFAULT_SECRET.readBigUInt64LE(16)) & MASK64;
    const keyed = (input2 + (input1 << 32n)) ^ bitflip;
    return rrmxmx(keyed & MASK64, BigInt(len));
  }

  if (len <= 16) {
    const bitflip1 =
      (DEFAULT_SECRET.readBigUInt64LE(24) ^ DEFAULT_SECRET.readBigUInt64LE(32)) & MASK64;
    const bitflip2 =
      (DEFAULT_SECRET.readBigUInt64LE(40) ^ DEFAULT_SECRET.readBigUInt64LE(48)) & MASK64;
    const inputLo = input.readBigUInt64LE(0) ^ bitflip1;
    const inputHi = input.readBigUInt64LE(len - 8) ^ bitflip2;
    const acc =
      (BigInt(len) + swap64(inputLo) + inputHi + mul128Fold64(inputLo, inputHi)) & MASK64;
    return xxh3Avalanche(acc);
  }

  if (len <= 128) {
    let acc = (BigInt(len) * PRIME64_1) & MASK64;
    if (len > 32) {
      if (len > 64) {
        if (len > 96) {
          acc = (acc + mix16B(input, 48, 96) + mix16B(input, len - 64, 112)) & MASK64;
        }
        acc = (acc + mix16B(input, 32, 64) + mix16B(input, len - 48, 80)) & MASK64;
      }
      acc = (acc + mix16B(input, 16, 32) + mix16B(input, len - 32, 48)) & MASK64;
    }
    acc = (acc + mix16B(input, 0, 0) + mix16B(input, len - 16, 16)) & MASK64;
    return xxh3Avalanche(acc);
  }

  if (len <= 240) {
    let acc = (BigInt(len) * PRIME64_1) & MASK64;
    const nbRounds = Math.floor(len / 16);
    for (let i = 0; i < 8; i++) {
      acc = (acc + mix16B(input, i * 16, i * 16)) & MASK64;
    }
    acc = xxh3Avalanche(acc);
    for (let i = 8; i < nbRounds; i++) {
      acc = (acc + mix16B(input, i * 16, (i - 8) * 16 + 3)) & MASK64;
    }
    acc = (acc + mix16B(input, len - 16, 136 - 17)) & MASK64;
    return xxh3Avalanche(acc);
  }

  // Long path (> 240 bytes): 8 accumulators, 64-byte stripes, 16 stripes per block (1024 bytes).
  const acc: bigint[] = [...INIT_ACC];
  const stripeLen = 64;
  const secretConsumeRate = 8;
  const stripesPerBlock = Math.floor((DEFAULT_SECRET.length - stripeLen) / secretConsumeRate); // 16
  const blockLen = stripeLen * stripesPerBlock; // 1024
  const nbBlocks = Math.floor((len - 1) / blockLen);

  for (let n = 0; n < nbBlocks; n++) {
    for (let s = 0; s < stripesPerBlock; s++) {
      accumulate512(acc, input, n * blockLen + s * stripeLen, s * secretConsumeRate);
    }
    scrambleAcc(acc, DEFAULT_SECRET.length - stripeLen);
  }

  const nbStripes = Math.floor((len - 1 - blockLen * nbBlocks) / stripeLen);
  for (let s = 0; s < nbStripes; s++) {
    accumulate512(acc, input, nbBlocks * blockLen + s * stripeLen, s * secretConsumeRate);
  }
  accumulate512(acc, input, len - stripeLen, DEFAULT_SECRET.length - stripeLen - 7);

  let result = (BigInt(len) * PRIME64_1) & MASK64;
  for (let i = 0; i < 4; i++) {
    result = (result + mix2Accs(acc[2 * i]!, acc[2 * i + 1]!, 11 + i * 16)) & MASK64;
  }
  return xxh3Avalanche(result);
}
