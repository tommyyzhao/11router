/**
 * xxHash64 signs every Claude OAuth request body (cch), so a wrong digest breaks
 * signing. Checked against published vectors and a textbook BigInt reference.
 */
import { describe, it, expect, vi } from "vitest";
import { randomFillSync, randomInt } from "node:crypto";
import { xxHash64, computeCch } from "../../open-sse/utils/claudeCloaking.js";

const CCH_SEED = 0x4D659218E32A3268n;
const SEEDS = [0n, CCH_SEED, 0xFFFFFFFFFFFFFFFFn];

const P1 = 0x9E3779B185EBCA87n, P2 = 0xC2B2AE3D27D4EB4Fn, P3 = 0x165667B19E3779F9n;
const P4 = 0x85EBCA77C2B2AE63n, P5 = 0x27D4EB2F165667C5n;
const u64 = (x) => BigInt.asUintN(64, x);
const rotl = (v, b) => u64((v << b) | (v >> (64n - b)));
const round = (acc, input) => u64(rotl(u64(acc + input * P2), 31n) * P1);

function reference(buf, seed) {
  let o = 0, h;
  if (buf.length >= 32) {
    const v = [u64(seed + P1 + P2), u64(seed + P2), u64(seed), u64(seed - P1)];
    for (; o + 32 <= buf.length; o += 32) {
      for (let i = 0; i < 4; i++) v[i] = round(v[i], buf.readBigUInt64LE(o + i * 8));
    }
    h = u64(rotl(v[0], 1n) + rotl(v[1], 7n) + rotl(v[2], 12n) + rotl(v[3], 18n));
    for (const x of v) h = u64((h ^ round(0n, x)) * P1 + P4);
  } else {
    h = u64(seed + P5);
  }
  h = u64(h + BigInt(buf.length));
  for (; o + 8 <= buf.length; o += 8) h = u64(rotl(h ^ round(0n, buf.readBigUInt64LE(o)), 27n) * P1 + P4);
  if (o + 4 <= buf.length) {
    h = u64(rotl(h ^ u64(BigInt(buf.readUInt32LE(o)) * P1), 23n) * P2 + P3);
    o += 4;
  }
  for (; o < buf.length; o++) h = u64(rotl(h ^ u64(BigInt(buf[o]) * P5), 11n) * P1);
  h = u64((h ^ (h >> 33n)) * P2);
  h = u64((h ^ (h >> 29n)) * P3);
  return h ^ (h >> 32n);
}

// A view of `length` random bytes starting `offset` bytes into its allocation.
function randomView(length, offset) {
  return Buffer.from(randomFillSync(new Uint8Array(length + offset)).buffer, offset, length);
}

function expectSame(buffer, seed) {
  const actual = xxHash64(buffer, seed);
  const expected = reference(buffer, seed);
  if (actual !== expected) {
    expect.fail(`length ${buffer.length}, offset ${buffer.byteOffset}, seed ${seed}: ${actual} != ${expected}`);
  }
}

describe("xxHash64", () => {
  it("matches published XXH64 vectors", () => {
    const hash = (text) => xxHash64(Buffer.from(text)).toString(16);
    expect(hash("")).toBe("ef46db3751d8e999");
    expect(hash("a")).toBe("d24ec4f1a98c6e5b");
    expect(hash("abc")).toBe("44bc2cf5ad770999");
    expect(hash("Nobody inspects the spammish repetition")).toBe("fbcea83c8a378bf1");
  });

  it("matches the reference for every length 0-256 at every alignment", () => {
    for (let length = 0; length <= 256; length++) {
      for (let offset = 0; offset < 8; offset++) {
        for (const seed of SEEDS) expectSame(randomView(length, offset), seed);
      }
    }
  });

  it("matches the reference on carry-heavy fill bytes", () => {
    for (const fill of [0x00, 0x7f, 0x80, 0xff]) {
      for (let length = 32; length <= 2048; length += 31) expectSame(Buffer.alloc(length, fill), CCH_SEED);
    }
  });

  it("matches the reference for random lengths up to 10 MB", () => {
    for (let i = 0; i < 200; i++) expectSame(randomView(randomInt(20_000), i % 8), CCH_SEED);
    expectSame(randomView(randomInt(1_000_000), 3), CCH_SEED);
    expectSame(randomView(10_000_000, 5), CCH_SEED);
  }, 60_000);

  it("signs a multi-byte UTF-8 body with the reference digest", () => {
    const body = JSON.stringify({ model: "claude-x", max_tokens: 8, messages: ["héllo 漢字 🚀 ".repeat(500)] });
    const view = body.replace('"model":"claude-x"', '"model":""').replace('"max_tokens":8,', "");
    const expected = (reference(Buffer.from(view, "utf8"), CCH_SEED) & 0xFFFFFn).toString(16).padStart(5, "0");
    expect(computeCch(body)).toBe(expected);
  });

  it("does not read the stripes of a large body as BigInts", () => {
    const buffer = randomView(1_000_000 + 31, 0);
    const reads = vi.spyOn(buffer, "readBigUInt64LE");
    xxHash64(buffer, CCH_SEED);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(3); // tail only
  });
});
