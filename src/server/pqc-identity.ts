import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  HYBRID_SEED_BYTES,
  b64urlEncode,
  buildPairingReceiptTranscript,
  buildServerChallengeSigningMessage,
  deriveHybridIdentityKeypair,
  generateHybridIdentitySeed,
  signHybrid,
  type HybridIdentityKeypair,
  type HybridSignatures,
} from "@hato/protocol";

export interface ServerIdentity {
  readonly keyFilePath: string;
  readonly keypair: HybridIdentityKeypair;
  readonly serverId: string;
  readonly serverPubkeyFp: string;
  readonly serverEd25519PkB64: string;
  readonly serverMldsa65PkB64: string;
  signPairingReceipt(input: {
    codeHashHex: string;
    deviceKeyFingerprintHex: string;
    deviceId: string;
    issuedAt: number;
  }): HybridSignatures;
  signChallenge(transcriptHash: Uint8Array): HybridSignatures;
}

export function loadOrCreateServerIdentity(keyFilePath: string): ServerIdentity {
  const absPath = resolve(keyFilePath);
  let seed: Uint8Array;

  if (existsSync(absPath)) {
    const raw = readFileSync(absPath);
    if (raw.byteLength !== HYBRID_SEED_BYTES) {
      throw new Error(
        `Invalid server identity key length at ${absPath}: expected ${HYBRID_SEED_BYTES} bytes, got ${raw.byteLength}`,
      );
    }
    seed = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
  } else {
    mkdirSync(dirname(absPath), { recursive: true });
    const candidate = generateHybridIdentitySeed();
    try {
      writeFileSync(absPath, candidate, { flag: "wx", mode: 0o600 });
      seed = candidate;
      try {
        chmodSync(absPath, 0o600);
      } catch {
        // Ignore chmod errors on non-POSIX filesystems.
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      const raw = readFileSync(absPath);
      if (raw.byteLength !== HYBRID_SEED_BYTES) {
        throw new Error(
          `Invalid server identity key length at ${absPath}: expected ${HYBRID_SEED_BYTES} bytes, got ${raw.byteLength}`,
        );
      }
      seed = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
    }
  }

  const keypair = deriveHybridIdentityKeypair(seed);
  const serverId = keypair.keyFingerprint;
  const serverEd25519PkB64 = b64urlEncode(keypair.ed25519Pk);
  const serverMldsa65PkB64 = b64urlEncode(keypair.mldsa65Pk);

  return {
    keyFilePath: absPath,
    keypair,
    serverId,
    serverPubkeyFp: keypair.keyFingerprint,
    serverEd25519PkB64,
    serverMldsa65PkB64,
    signPairingReceipt(input) {
      const msg = buildPairingReceiptTranscript({
        codeHashHex: input.codeHashHex,
        deviceKeyFingerprintHex: input.deviceKeyFingerprintHex,
        serverId,
        deviceId: input.deviceId,
        issuedAt: input.issuedAt,
      });
      return signHybrid(keypair, msg);
    },
    signChallenge(transcriptHash) {
      return signHybrid(keypair, buildServerChallengeSigningMessage(transcriptHash));
    },
  };
}
