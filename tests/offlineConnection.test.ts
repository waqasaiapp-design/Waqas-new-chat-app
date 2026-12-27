import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FAST_RECONNECT_ATTEMPTS,
  getConnectionStateLabel,
  getReconnectBackoffMs,
  INITIAL_RECONNECT_DELAY_MS,
  isHeartbeatPacket,
  isRecoveringPeerState,
  MAX_RECONNECT_DELAY_MS,
  shouldPreservePeerStateOnDiscovery,
} from '../src/lib/nearbyProtocol';
import {
  getSharedNearbyTransportManager,
  NearbyTransportManager,
} from '../src/lib/nearbyTransport';
import { NearbyPeer, NearbyPublicIdentity, NearbySettings } from '../src/types/nearby';

function makeIdentity(): NearbyPublicIdentity {
  return {
    peerId: 'me_1',
    deviceName: 'My Android',
    username: 'me',
    displayName: 'Me',
    publicKeyJwk: '{}',
    platform: 'android',
  };
}

function makeSettings(): NearbySettings {
  return {
    discoveryEnabled: true,
    invisibleMode: false,
    requireApproval: true,
    deviceAlias: 'My Android',
    shareProfilePhoto: false,
    autoSelectFastestTransport: true,
    blockedPeerIds: [],
  };
}

function makePeer(overrides: Partial<NearbyPeer> = {}): NearbyPeer {
  const now = Date.now();
  return {
    peerId: 'peer_1',
    deviceName: 'Friend Android',
    username: 'friend',
    displayName: 'Friend',
    platform: 'android',
    transport: 'nearby-connections',
    transportStatusLabel: 'Nearby Connection Established',
    approxRangeLabel: '~20-50m Nearby wireless range',
    state: 'connected',
    discoveredAt: now,
    lastSeenAt: now,
    lastConnectedAt: now,
    pairedAt: now,
    blocked: false,
    ...overrides,
  };
}

describe('offline persistent connection protocol helpers', () => {
  it('validates heartbeat-ping and heartbeat-pong packets strictly', () => {
    assert.equal(isHeartbeatPacket({ kind: 'heartbeat-ping', seq: 1, sentAt: Date.now() }), true);
    assert.equal(isHeartbeatPacket({ kind: 'heartbeat-pong', seq: 42, sentAt: Date.now() }), true);

    assert.equal(isHeartbeatPacket(null), false);
    assert.equal(isHeartbeatPacket({ kind: 'heartbeat-ping', seq: -1, sentAt: Date.now() }), false);
    assert.equal(isHeartbeatPacket({ kind: 'heartbeat-pong', seq: 1, sentAt: NaN }), false);
    assert.equal(isHeartbeatPacket({ kind: 'disconnect-notice', peerId: 'a', reason: 'x' }), false);
  });

  it('computes bounded exponential reconnect backoff delays indefinitely without giving up', () => {
    assert.equal(getReconnectBackoffMs(1), INITIAL_RECONNECT_DELAY_MS);
    assert.equal(getReconnectBackoffMs(2), INITIAL_RECONNECT_DELAY_MS * 2);
    assert.equal(getReconnectBackoffMs(3), INITIAL_RECONNECT_DELAY_MS * 4);
    assert.equal(getReconnectBackoffMs(20), MAX_RECONNECT_DELAY_MS);
    assert.equal(getReconnectBackoffMs(200), MAX_RECONNECT_DELAY_MS);
    assert.ok(FAST_RECONNECT_ATTEMPTS >= 3);
  });

  it('returns exact required labels for all 5 offline connection states', () => {
    assert.equal(getConnectionStateLabel('connected'), 'Connected');
    assert.equal(getConnectionStateLabel('reconnecting'), 'Reconnecting');
    assert.equal(getConnectionStateLabel('temporarily-disconnected'), 'Temporarily Disconnected');
    assert.equal(getConnectionStateLabel('waiting-for-device'), 'Waiting for Device');
    assert.equal(getConnectionStateLabel('manually-disconnected'), 'Manually Disconnected');

    assert.equal(isRecoveringPeerState('reconnecting'), true);
    assert.equal(isRecoveringPeerState('temporarily-disconnected'), true);
    assert.equal(isRecoveringPeerState('waiting-for-device'), true);
    assert.equal(isRecoveringPeerState('connected'), false);
    assert.equal(isRecoveringPeerState('manually-disconnected'), false);
  });

  it('preserves active and recovering peer states against late discovery events', () => {
    assert.equal(shouldPreservePeerStateOnDiscovery('connected'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('connecting'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('reconnecting'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('temporarily-disconnected'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('waiting-for-device'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('manually-disconnected'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('request-sent'), true);
    assert.equal(shouldPreservePeerStateOnDiscovery('request-received'), true);

    assert.equal(shouldPreservePeerStateOnDiscovery('discovered'), false);
    assert.equal(shouldPreservePeerStateOnDiscovery('disconnected'), false);
    assert.equal(shouldPreservePeerStateOnDiscovery('rejected'), false);
    assert.equal(shouldPreservePeerStateOnDiscovery(undefined), false);
  });
});

describe('NearbyTransportManager persistent lifecycle guards', () => {
  it('reuses a shared manager instance across tab switches', () => {
    const a = getSharedNearbyTransportManager();
    const b = getSharedNearbyTransportManager();
    assert.equal(a, b);
  });

  it('keeps active in-memory peers intact when seedStoredPeers runs on tab return', () => {
    const manager = new NearbyTransportManager();
    manager.configure({
      identity: makeIdentity(),
      settings: makeSettings(),
      events: {},
    });

    (manager as unknown as { peersMap: Map<string, NearbyPeer> }).peersMap.set(
      'peer_1',
      makePeer({ state: 'connected', transportStatusLabel: 'Nearby Connection Established' })
    );

    manager.seedStoredPeers([
      makePeer({ state: 'disconnected', transportStatusLabel: 'Disconnected' }),
    ]);

    const after = manager.getPeers().find((p) => p.peerId === 'peer_1');
    assert.equal(after?.state, 'connected');
    manager.dispose();
  });

  it('restores remembered paired peers as waiting-for-device unless manually disconnected', () => {
    const manager = new NearbyTransportManager();
    manager.configure({
      identity: makeIdentity(),
      settings: makeSettings(),
      events: {},
    });

    manager.seedStoredPeers([
      makePeer({ peerId: 'peer_auto', state: 'connected', manuallyDisconnected: false }),
      makePeer({ peerId: 'peer_manual', state: 'manually-disconnected', manuallyDisconnected: true }),
    ]);

    const autoPeer = manager.getPeers().find((p) => p.peerId === 'peer_auto');
    const manualPeer = manager.getPeers().find((p) => p.peerId === 'peer_manual');

    // Immediately scheduled for recovery (reconnecting or waiting-for-device) without forgetting the peer!
    assert.ok(autoPeer && isRecoveringPeerState(autoPeer.state));
    assert.equal(manualPeer?.state, 'manually-disconnected');
    assert.equal(manualPeer?.manuallyDisconnected, true);

    manager.dispose();
  });

  it('handles manual disconnect cleanly, remembers the peer, and never auto-reconnects', async () => {
    const originalWindow = (globalThis as Record<string, unknown>).window;
    const prevDisconnectCalls: string[] = [];
    (globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      Capacitor: {
        Plugins: {
          WaqasNearby: {
            disconnectPeer: async ({ peerId }: { peerId: string }) => {
              prevDisconnectCalls.push(peerId);
            },
            sendPayload: async () => {},
            addListener: async () => ({ remove: () => {} }),
          },
        },
      },
    };

    try {
      const manager = new NearbyTransportManager();
      manager.configure({
        identity: makeIdentity(),
        settings: makeSettings(),
        events: {},
      });
      (manager as unknown as { peersMap: Map<string, NearbyPeer> }).peersMap.set(
        'peer_1',
        makePeer({ state: 'connected' })
      );

      await manager.disconnectPeer('peer_1');
      assert.deepEqual(prevDisconnectCalls, ['peer_1']);
      const afterManual = manager.getPeers().find((p) => p.peerId === 'peer_1');
      assert.equal(afterManual?.state, 'manually-disconnected');
      assert.equal(afterManual?.manuallyDisconnected, true);

      // Unexpected drop after manual disconnect must NOT schedule auto-reconnect.
      (manager as unknown as { handleUnexpectedDrop: (id: string, r?: string) => void }).handleUnexpectedDrop(
        'peer_1',
        'Radio glitch'
      );
      assert.equal(manager.getPeers().find((p) => p.peerId === 'peer_1')?.state, 'manually-disconnected');

      // Detaching UI events must not throw or clear the remembered peer map
      manager.detachEvents();
      assert.equal(manager.getPeers().length, 1);

      manager.dispose();
    } finally {
      if (originalWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = originalWindow;
      }
    }
  });
});
