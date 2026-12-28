import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decodeCompactInviteToken,
  decodeOfflinePairingInput,
  encodeCompactInviteToken,
  formatPairingCode,
  isValidPairingCode,
  MAX_COMPACT_QR_BYTES,
  normalizePairingCode,
} from '../src/lib/nearbyProtocol';
import { parseDevicePairingInput } from '../src/lib/devicePairingUtils';

describe('Offline Device Pairing compact QR & code normalization', () => {
  it('preserves full inviteId (17–19+ chars) without truncation inside WN2 QR token', () => {
    const legacy19 = 'inv_m4r5x1ab_3f9c2d';
    const compact17 = 'inv_m4r5x1ab_3f9c';
    const expiresAt = Date.now() + 5 * 60 * 1000;

    for (const inviteId of [legacy19, compact17]) {
      const token = encodeCompactInviteToken({
        v: 2,
        inviteId,
        pairingCode: '3140 2664',
        hostName: 'Waqas Android Phone',
        expiresAt,
      });
      assert.ok(token.length <= MAX_COMPACT_QR_BYTES, `token too long: ${token.length}`);
      const decoded = decodeCompactInviteToken(token);
      assert.equal(decoded.inviteId, inviteId);
      assert.equal(decoded.pairingCode, '31402664');
    }
  });

  it('normalizes spaces, smart dashes, and zero-width characters in 6-8 digit pairing codes', () => {
    assert.equal(normalizePairingCode('\u200B 3140\u20132664 \uFEFF'), '31402664');
    assert.equal(formatPairingCode('31402664'), '3140 2664');
    assert.equal(isValidPairingCode('3140 2664'), true);

    const parsed = decodeOfflinePairingInput('3140 2664');
    assert.equal(parsed.kind, 'pairing-code');
    if (parsed.kind === 'pairing-code') {
      assert.equal(parsed.code, '31402664');
    }
  });

  it('gives clear guidance when a user enters the wrong pairing system code', () => {
    // Linked Devices alphanumeric code entered into Offline Pairing
    assert.throws(
      () => decodeOfflinePairingInput('K7M9-P2QX'),
      /Linked Devices account code/
    );
    assert.throws(
      () =>
        decodeOfflinePairingInput(
          JSON.stringify({ type: 'waqas-device-link', v: 2, pairId: 'pair_12345678', nonce: 'nonce_12345678' })
        ),
      /Linked Devices account QR code/
    );

    // Offline 8-digit code containing 0/1 entered into Linked Devices
    assert.throws(
      () => parseDevicePairingInput('3140 2664'),
      /Nearby Offline Pairing code/
    );
  });
});
