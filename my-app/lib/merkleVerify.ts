import { gatewayAuthHeaders, gatewayOrigin } from "@/lib/command/gateway";

const ZERO64 = BigInt(0);
const MASK64 = BigInt("0xffffffffffffffff");

const RC: bigint[] = [
  "0x0000000000000001", "0x0000000000008082", "0x800000000000808a", "0x8000000080008000",
  "0x000000000000808b", "0x0000000080000001", "0x8000000080008081", "0x8000000000008009",
  "0x000000000000008a", "0x0000000000000088", "0x0000000080008009", "0x000000008000000a",
  "0x000000008000808b", "0x800000000000008b", "0x8000000000008089", "0x8000000000008003",
  "0x8000000000008002", "0x8000000000000080", "0x000000000000800a", "0x800000008000000a",
  "0x8000000080008081", "0x8000000000008080", "0x0000000080000001", "0x8000000080008008",
].map((h) => BigInt(h));

const ROT = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

function rotl64(x: bigint, n: number): bigint {
  if (n === 0) return x & MASK64;
  const s = BigInt(n);
  return ((x << s) | ((x & MASK64) >> (BigInt(64) - s))) & MASK64;
}

function keccakF1600(st: bigint[]) {
  const bc = new Array<bigint>(5);
  const t = new Array<bigint>(25);

  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      bc[x] = st[x] ^ st[x + 5] ^ st[x + 10] ^ st[x + 15] ^ st[x + 20];
    }
    for (let x = 0; x < 5; x++) {
      const d = bc[(x + 4) % 5] ^ rotl64(bc[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) {
        st[x + y] = (st[x + y] ^ d) & MASK64;
      }
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        const srcIdx = x + 5 * y;
        const dstX = y;
        const dstY = (2 * x + 3 * y) % 5;
        t[dstX + 5 * dstY] = rotl64(st[srcIdx], ROT[srcIdx]);
      }
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) {
        st[x + y] = (t[x + y] ^ ((~t[(x + 1) % 5 + y] & MASK64) & t[(x + 2) % 5 + y])) & MASK64;
      }
    }
    st[0] = (st[0] ^ RC[round]) & MASK64;
  }
}

/**
 * Pure TypeScript Keccak-256 (0x01 padding delimiter matching Ethereum / Solidity keccak256).
 */
export function keccak256Bytes(data: Uint8Array): Uint8Array {
  const rateBytes = 136; // 1088 bits
  const totalLen = Math.ceil((data.length + 1) / rateBytes) * rateBytes;
  const padded = new Uint8Array(Math.max(rateBytes, totalLen));
  padded.set(data);
  padded[data.length] = 0x01;
  padded[padded.length - 1] |= 0x80;

  const st = new Array<bigint>(25).fill(ZERO64);
  for (let off = 0; off < padded.length; off += rateBytes) {
    for (let w = 0; w < rateBytes / 8; w++) {
      const base = off + w * 8;
      let lane = ZERO64;
      for (let b = 0; b < 8; b++) {
        lane |= BigInt(padded[base + b]) << BigInt(8 * b);
      }
      st[w] ^= lane;
    }
    keccakF1600(st);
  }

  const out = new Uint8Array(32);
  for (let w = 0; w < 4; w++) {
    const lane = st[w];
    for (let b = 0; b < 8; b++) {
      out[w * 8 + b] = Number((lane >> BigInt(8 * b)) & BigInt(0xff));
    }
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return (
    "0x" +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

export function hashSortedPair(aHex: string, bHex: string): string {
  const aBig = BigInt(aHex);
  const bBig = BigInt(bHex);
  const [first, second] = aBig <= bBig ? [aHex, bHex] : [bHex, aHex];
  const combined = new Uint8Array(64);
  combined.set(hexToBytes(first), 0);
  combined.set(hexToBytes(second), 32);
  return bytesToHex(keccak256Bytes(combined));
}

export function verifyMerkleInclusionProof(
  leafHash: string,
  proof: string[],
  expectedRoot: string
): boolean {
  if (!leafHash || !expectedRoot || !Array.isArray(proof)) return false;
  let computed = leafHash;
  for (const sibling of proof) {
    computed = hashSortedPair(computed, sibling);
  }
  return computed.toLowerCase() === expectedRoot.toLowerCase();
}

export interface MerkleProofBundle {
  eventId: string;
  batchId: number | null;
  merkleRoot: string | null;
  leafHash: string | null;
  proof: string[] | null;
  anchorStatus: string;
  txHash: string | null;
  gasUsed: string | null;
  confirmationMs: number | null;
  verifiedLocally: boolean;
  verifiedInBrowser: boolean;
}

export async function fetchAndVerifyEventProof(eventId: string): Promise<MerkleProofBundle> {
  const res = await fetch(`${gatewayOrigin()}/api/merkle/proof/${encodeURIComponent(eventId)}`, {
    headers: gatewayAuthHeaders(),
  });
  if (!res.ok) {
    throw new Error(`Proof fetch failed (${res.status})`);
  }
  const data = await res.json();
  const verifiedInBrowser =
    Boolean(data.leafHash && data.merkleRoot && Array.isArray(data.proof)) &&
    verifyMerkleInclusionProof(data.leafHash, data.proof, data.merkleRoot);
  return {
    ...data,
    verifiedInBrowser,
  };
}
