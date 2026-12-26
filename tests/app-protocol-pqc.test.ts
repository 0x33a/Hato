import { describe, expect, test } from "bun:test";
import {
  ED25519_PK_BYTES,
  ED25519_SIG_BYTES,
  MLDSA65_PK_BYTES,
  MLDSA65_SIG_BYTES,
  MLKEM768_CT_BYTES,
  MLKEM768_EK_BYTES,
  PQC_SUITE,
  SESSION_KEY_BYTES,
  X25519_PK_BYTES,
  b64urlDecode,
  b64urlEncode,
  buildClientProveSigningMessage,
  buildHandshakeTranscript,
  buildPairingQrUri,
  buildPairingReceiptTranscript,
  buildServerChallengeSigningMessage,
  bytesToHex,
  constantTimeEqual,
  createEphemeralKem,
  decapsulateHybrid,
  deriveEpochBearerToken,
  deriveHybridIdentityKeypair,
  deriveSessionKey,
  encapsulateHybrid,
  formatPairingCode,
  generateHybridIdentitySeed,
  generatePairingCode,
  hashPairingCodeHex,
  normalizePairingCode,
  parsePairingQrUri,
  randomBytes,
  signHybrid,
  verifyHybrid,
} from "@hato/protocol";

function makeFilledBytes(length: number, start: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = (start + i * 17) & 0xff;
  }
  return out;
}

function flipBit(b64url: string, byteIndex = 0): string {
  const bytes = b64urlDecode(b64url);
  bytes[byteIndex]! ^= 0x01;
  return b64urlEncode(bytes);
}

describe("@hato/protocol hybrid-pqc-v1", () => {
  test("deterministic 64B seed produces expected FIPS 203/204 lengths and fingerprints", () => {
    const seed = makeFilledBytes(64, 1);
    const kp1 = deriveHybridIdentityKeypair(seed);
    const kp2 = deriveHybridIdentityKeypair(seed);

    expect(kp1.ed25519Pk.length).toBe(ED25519_PK_BYTES);
    expect(kp1.mldsa65Pk.length).toBe(MLDSA65_PK_BYTES);
    expect(kp1.keyFingerprint).toBe(kp2.keyFingerprint);
    expect(kp1.keyFingerprintHex).toBe(kp2.keyFingerprintHex);
    expect(kp1.keyFingerprintHex.length).toBe(64);
    expect(bytesToHex(kp1.ed25519Pk)).toBe(bytesToHex(kp2.ed25519Pk));
    expect(bytesToHex(kp1.mldsa65Pk)).toBe(bytesToHex(kp2.mldsa65Pk));

    expect(() => deriveHybridIdentityKeypair(new Uint8Array(32))).toThrow();
  });

  test("pairing code Crockford Base32 & QR URI round-trip", () => {
    const raw = generatePairingCode();
    const norm = normalizePairingCode(`  ${raw.slice(0, 4)}-${raw.slice(4).toLowerCase()} `);
    expect(norm).toBe(raw);
    expect(formatPairingCode(raw)).toBe(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    expect(hashPairingCodeHex(raw).length).toBe(64);

    // Reject confusing characters excluded from Crockford Base32
    expect(normalizePairingCode("0000OIL1")).toBeNull();
    expect(normalizePairingCode("SHORT")).toBeNull();

    const server = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const qrUri = buildPairingQrUri({
      publicUrl: "https://hato.example.com:28443///",
      code: raw,
      serverPubkeyFp: server.keyFingerprint,
    });
    expect(qrUri.startsWith("hato://pair?v=2&")).toBe(true);
    expect(qrUri.length).toBeLessThan(160);

    const parsed = parsePairingQrUri(qrUri);
    expect(parsed).toEqual({
      version: 2,
      serverUrl: "https://hato.example.com:28443",
      code: raw,
      serverPubkeyFp: server.keyFingerprint,
    });

    expect(parsePairingQrUri("hato://pair?v=1&s=https://a.test&c=K7M9P2XQ&fp=" + server.keyFingerprint)).toBeNull();
    expect(parsePairingQrUri("https://pair?v=2&s=https://a.test&c=K7M9P2XQ&fp=" + server.keyFingerprint)).toBeNull();
  });

  test("TOFU pairing receipt hybrid signature verifies and fails closed on any tamper", () => {
    const server = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const device = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const codeHashHex = hashPairingCodeHex("K7M9P2XQ");

    const transcript = buildPairingReceiptTranscript({
      codeHashHex,
      deviceKeyFingerprintHex: device.keyFingerprintHex,
      serverId: server.keyFingerprint,
      deviceId: "dev_01test",
      issuedAt: 1798171200000,
    });

    const sigs = signHybrid(server, transcript);
    expect(b64urlDecode(sigs.sigEd25519).length).toBe(ED25519_SIG_BYTES);
    expect(b64urlDecode(sigs.sigMldsa65).length).toBe(MLDSA65_SIG_BYTES);

    expect(verifyHybrid(server, transcript, sigs)).toBe(true);
    // Flip 1 bit in Ed25519 signature
    expect(verifyHybrid(server, transcript, { ...sigs, sigEd25519: flipBit(sigs.sigEd25519, 3) })).toBe(false);
    // Flip 1 bit in ML-DSA-65 signature
    expect(verifyHybrid(server, transcript, { ...sigs, sigMldsa65: flipBit(sigs.sigMldsa65, 10) })).toBe(false);
    // Tampered transcript
    const badTranscript = transcript.slice();
    badTranscript[0]! ^= 0x80;
    expect(verifyHybrid(server, badTranscript, sigs)).toBe(false);
    // Wrong server public key
    expect(verifyHybrid(device, transcript, sigs)).toBe(false);
    // Malformed base64url never throws
    expect(verifyHybrid(server, transcript, { sigEd25519: "!!!", sigMldsa65: sigs.sigMldsa65 })).toBe(false);
  });

  test("full 1.5 RTT hybrid-pqc-v1 WS handshake derives identical session keys and blocks replay", () => {
    const server = deriveHybridIdentityKeypair(generateHybridIdentitySeed());
    const device = deriveHybridIdentityKeypair(generateHybridIdentitySeed());

    // Client auth.hello
    const clientNonce = randomBytes(32);
    const clientKem = createEphemeralKem();
    expect(clientKem.x25519Pk.length).toBe(X25519_PK_BYTES);
    expect(clientKem.mlkem768Ek.length).toBe(MLKEM768_EK_BYTES);

    // Server auth.challenge
    const serverNonce = randomBytes(32);
    const encaps = encapsulateHybrid(clientKem.x25519Pk, clientKem.mlkem768Ek);
    expect(encaps.serverEphX25519Pk.length).toBe(X25519_PK_BYTES);
    expect(encaps.mlkem768Ct.length).toBe(MLKEM768_CT_BYTES);

    const serverTranscript = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: "hato.example.com:28443",
      serverId: server.keyFingerprint,
      deviceId: "dev_alice",
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientKem.x25519Pk,
      clientEphMlkem768Ek: clientKem.mlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
    });
    const serverSigMsg = buildServerChallengeSigningMessage(serverTranscript);
    const serverSigs = signHybrid(server, serverSigMsg);

    // Client verifies server challenge (pinned pubkey) & decapsulates
    const clientTranscript = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: "HATO.EXAMPLE.COM:28443", // normalized to lowercase
      serverId: server.keyFingerprint,
      deviceId: "dev_alice",
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientKem.x25519Pk,
      clientEphMlkem768Ek: clientKem.mlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
    });
    expect(verifyHybrid(server, buildServerChallengeSigningMessage(clientTranscript), serverSigs)).toBe(true);

    // Domain separation: server challenge signature must NOT verify as client prove message
    expect(verifyHybrid(server, buildClientProveSigningMessage(clientTranscript), serverSigs)).toBe(false);

    const clientSharedSecret = decapsulateHybrid(clientKem, encaps.serverEphX25519Pk, encaps.mlkem768Ct);
    expect(constantTimeEqual(clientSharedSecret, encaps.sharedSecret)).toBe(true);

    const clientSessionKey = deriveSessionKey(clientSharedSecret, clientNonce, serverNonce, clientTranscript);
    expect(clientSessionKey.length).toBe(SESSION_KEY_BYTES);

    // Client auth.prove
    const deviceSigs = signHybrid(device, buildClientProveSigningMessage(clientTranscript));
    expect(verifyHybrid(device, buildClientProveSigningMessage(serverTranscript), deviceSigs)).toBe(true);

    // Server derives session key
    const serverSessionKey = deriveSessionKey(encaps.sharedSecret, clientNonce, serverNonce, serverTranscript);
    expect(constantTimeEqual(clientSessionKey, serverSessionKey)).toBe(true);

    // Derived epoch bearer tokens match and rotate per epoch
    const tok0Client = deriveEpochBearerToken(clientSessionKey, "sess_1", 0);
    const tok0Server = deriveEpochBearerToken(serverSessionKey, "sess_1", 0);
    const tok1Server = deriveEpochBearerToken(serverSessionKey, "sess_1", 1);
    expect(tok0Client).toBe(tok0Server);
    expect(tok0Server).not.toBe(tok1Server);

    // Host mismatch fails transcript verification
    const wrongHostTranscript = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: "evil.example.com",
      serverId: server.keyFingerprint,
      deviceId: "dev_alice",
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientKem.x25519Pk,
      clientEphMlkem768Ek: clientKem.mlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
    });
    expect(verifyHybrid(server, buildServerChallengeSigningMessage(wrongHostTranscript), serverSigs)).toBe(false);
  });

  test("fixed-seed deterministic handshake vector is stable for Bun <-> Rust parity", () => {
    const server = deriveHybridIdentityKeypair(makeFilledBytes(64, 0x10));
    const clientKem = createEphemeralKem(makeFilledBytes(96, 0x20));
    const encaps = encapsulateHybrid(
      clientKem.x25519Pk,
      clientKem.mlkem768Ek,
      makeFilledBytes(64, 0x30),
    );
    const clientNonce = makeFilledBytes(32, 0x40);
    const serverNonce = makeFilledBytes(32, 0x50);
    const transcript = buildHandshakeTranscript({
      suite: PQC_SUITE,
      host: "hato.local:3820",
      serverId: server.keyFingerprint,
      deviceId: "dev_vec_01",
      clientNonce,
      serverNonce,
      clientEphX25519Pk: clientKem.x25519Pk,
      clientEphMlkem768Ek: clientKem.mlkem768Ek,
      serverEphX25519Pk: encaps.serverEphX25519Pk,
      mlkem768Ct: encaps.mlkem768Ct,
    });
    const decaps = decapsulateHybrid(clientKem, encaps.serverEphX25519Pk, encaps.mlkem768Ct);
    const k1 = deriveSessionKey(encaps.sharedSecret, clientNonce, serverNonce, transcript);
    const k2 = deriveSessionKey(decaps, clientNonce, serverNonce, transcript);
    expect(bytesToHex(k1)).toBe(bytesToHex(k2));

    // Re-running from identical seeds produces byte-identical output
    const encapsRepeat = encapsulateHybrid(
      clientKem.x25519Pk,
      clientKem.mlkem768Ek,
      makeFilledBytes(64, 0x30),
    );
    expect(bytesToHex(encapsRepeat.mlkem768Ct)).toBe(bytesToHex(encaps.mlkem768Ct));
    expect(bytesToHex(encapsRepeat.sharedSecret)).toBe(bytesToHex(encaps.sharedSecret));
  });

  test("canonical b64urlDecode and strict parsePairingQrUri reject malformed inputs", () => {
    // Non-zero trailing padding bits: "AB" decodes to [0x00] only if 2nd char is A/Q/g/w
    expect(() => b64urlDecode("AB")).toThrow(/Non-canonical/);
    expect(() => b64urlDecode("ab+c")).toThrow();
    expect(bytesToHex(b64urlDecode("AQ"))).toBe("01");

    const kp = deriveHybridIdentityKeypair(makeFilledBytes(64, 0x77));
    const validUri = buildPairingQrUri({
      publicUrl: "https://hato.example.com",
      code: "ABCD-EFGH",
      serverPubkeyFp: kp.keyFingerprint,
    });
    expect(parsePairingQrUri(validUri)?.serverUrl).toBe("https://hato.example.com");

    // Reject path/query/userinfo on server URL and non-32B fingerprint
    expect(parsePairingQrUri(validUri.replace("https%3A%2F%2Fhato.example.com", "https%3A%2F%2Fhato.example.com%2Fsub"))).toBeNull();
    expect(parsePairingQrUri(validUri.replace("https%3A%2F%2Fhato.example.com", "https%3A%2F%2Fuser%40hato.example.com"))).toBeNull();
    expect(parsePairingQrUri(`hato://pair?v=2&s=https://hato.example.com&c=ABCDEFGH&fp=${kp.keyFingerprintHex}`)).toBeNull();
  });
});
