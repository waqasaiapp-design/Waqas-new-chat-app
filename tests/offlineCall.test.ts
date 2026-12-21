import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  canTransportSupportLiveCalls,
  isValidCallSignalPacket,
} from '../src/lib/nearbyProtocol';
import { OfflineCallEngine } from '../src/lib/offlineCallEngine';
import { NearbyCallSession, NearbyPeer } from '../src/types/nearby';

function makePeer(overrides: Partial<NearbyPeer> = {}): NearbyPeer {
  const now = Date.now();
  return {
    peerId: 'peer_test_1',
    deviceName: 'Pixel Nearby',
    username: 'pixel_user',
    displayName: 'Pixel User',
    platform: 'android',
    transport: 'wifi-direct',
    transportStatusLabel: 'Connected via Wi-Fi Direct',
    approxRangeLabel: '~30-60m',
    state: 'connected',
    discoveredAt: now,
    lastSeenAt: now,
    blocked: false,
    ...overrides,
  };
}

describe('offline calling protocol guards', () => {
  it('allows live audio/video calls only on high-bandwidth local P2P transports', () => {
    assert.equal(canTransportSupportLiveCalls('wifi-direct'), true);
    assert.equal(canTransportSupportLiveCalls('nearby-connections'), true);
    assert.equal(canTransportSupportLiveCalls('multipeer-connectivity'), true);
    assert.equal(canTransportSupportLiveCalls('webrtc-local-p2p'), true);

    assert.equal(canTransportSupportLiveCalls('ble-gatt'), false);
    assert.equal(canTransportSupportLiveCalls('web-bluetooth'), false);
  });

  it('validates call-signal packets strictly', () => {
    assert.equal(
      isValidCallSignalPacket({
        kind: 'call-signal',
        callId: 'oc_1234',
        callType: 'audio',
        action: 'invite',
        sentAt: Date.now(),
      }),
      true
    );
    assert.equal(
      isValidCallSignalPacket({
        kind: 'call-signal',
        callId: 'oc_1234',
        callType: 'video',
        action: 'offer',
        sentAt: Date.now(),
        sdp: { type: 'offer', sdp: 'v=0...' },
      }),
      true
    );

    assert.equal(isValidCallSignalPacket(null), false);
    assert.equal(isValidCallSignalPacket({ kind: 'ping' }), false);
    assert.equal(
      isValidCallSignalPacket({
        kind: 'call-signal',
        callId: '',
        callType: 'audio',
        action: 'invite',
        sentAt: Date.now(),
      }),
      false
    );
    assert.equal(
      isValidCallSignalPacket({
        kind: 'call-signal',
        callId: 'oc_1234',
        callType: 'hologram',
        action: 'invite',
        sentAt: Date.now(),
      }),
      false
    );
    assert.equal(
      isValidCallSignalPacket({
        kind: 'call-signal',
        callId: 'oc_1234',
        callType: 'video',
        action: 'unknown-action',
        sentAt: Date.now(),
      }),
      false
    );
  });
});

describe('OfflineCallEngine safety & signaling guards', () => {
  it('refuses calling disconnected peers without sending any signal', async () => {
    const errors: string[] = [];
    let signalsSent = 0;

    const engine = new OfflineCallEngine({
      sendSignal: async () => {
        signalsSent += 1;
        return true;
      },
      setNativeSpeakerphone: async () => ({ ok: false, usedNative: false }),
      resetNativeSpeakerphone: async () => {},
      onSessionChanged: () => {},
      onLocalStreamChanged: () => {},
      onRemoteStreamChanged: () => {},
      onError: (msg) => errors.push(msg),
    });

    const ok = await engine.startCall(makePeer({ state: 'disconnected' }), 'audio');
    assert.equal(ok, false);
    assert.equal(signalsSent, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /connect/i);
    engine.dispose();
  });

  it('honestly blocks BLE GATT peers from starting live audio/video calls', async () => {
    const errors: string[] = [];
    let signalsSent = 0;

    const engine = new OfflineCallEngine({
      sendSignal: async () => {
        signalsSent += 1;
        return true;
      },
      setNativeSpeakerphone: async () => ({ ok: false, usedNative: false }),
      resetNativeSpeakerphone: async () => {},
      onSessionChanged: () => {},
      onLocalStreamChanged: () => {},
      onRemoteStreamChanged: () => {},
      onError: (msg) => errors.push(msg),
    });

    const ok = await engine.startCall(makePeer({ transport: 'ble-gatt' }), 'video');
    assert.equal(ok, false);
    assert.equal(signalsSent, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /bluetooth le/i);
    assert.match(errors[0], /wi-fi direct/i);
    engine.dispose();
  });

  it('handles incoming invite on supported transport and rejects busy or BLE invites', async () => {
    const sent: Array<{ peerId: string; action: string; reason?: string }> = [];
    let currentSession: NearbyCallSession | null = null;

    const engine = new OfflineCallEngine({
      sendSignal: async (peerId, pkt) => {
        sent.push({ peerId, action: pkt.action, reason: pkt.reason });
        return true;
      },
      setNativeSpeakerphone: async () => ({ ok: false, usedNative: false }),
      resetNativeSpeakerphone: async () => {},
      onSessionChanged: (s) => {
        currentSession = s;
      },
      onLocalStreamChanged: () => {},
      onRemoteStreamChanged: () => {},
      onError: () => {},
    });

    // BLE incoming invite should be rejected
    await engine.handleIncomingSignal(
      makePeer({ peerId: 'ble_peer', transport: 'ble-gatt' }),
      {
        kind: 'call-signal',
        callId: 'oc_ble_1',
        callType: 'audio',
        action: 'invite',
        sentAt: Date.now(),
      },
      'ble-gatt'
    );
    assert.equal(currentSession, null);
    assert.equal(sent[0]?.action, 'reject');

    // Valid Wi-Fi Direct invite moves to ringing and sends ringing ACK
    await engine.handleIncomingSignal(
      makePeer({ peerId: 'wifi_peer_1', transport: 'wifi-direct' }),
      {
        kind: 'call-signal',
        callId: 'oc_ok_1',
        callType: 'video',
        action: 'invite',
        sentAt: Date.now(),
      },
      'wifi-direct'
    );
    const incoming = engine.getSession();
    assert.equal(incoming?.state, 'ringing');
    assert.equal(incoming?.callId, 'oc_ok_1');
    assert.equal(sent[1]?.action, 'ringing');

    // Second concurrent invite should be rejected as busy
    await engine.handleIncomingSignal(
      makePeer({ peerId: 'wifi_peer_2', transport: 'wifi-direct' }),
      {
        kind: 'call-signal',
        callId: 'oc_busy_2',
        callType: 'audio',
        action: 'invite',
        sentAt: Date.now(),
      },
      'wifi-direct'
    );
    assert.equal(sent[2]?.peerId, 'wifi_peer_2');
    assert.equal(sent[2]?.action, 'reject');
    assert.match(sent[2]?.reason || '', /busy/i);

    engine.dispose();
  });
});
