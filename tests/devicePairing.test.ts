import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import QRCode from 'qrcode';
import { DevicePairingService } from '../server/devicePairingService';
import {
  buildDevicePairingQrPayload,
  detectFriendlyDeviceMeta,
  DEVICE_PAIRING_TTL_MS,
  DEVICE_PAIRING_TTL_SECONDS,
  formatPairingCodeDisplay,
  formatPairingCountdown,
  normalizePairingCode,
  parseDevicePairingInput,
} from '../src/lib/devicePairingUtils';

describe('devicePairingUtils & pure vector QR generation', () => {
  it('formats 120-second countdown as MM:SS accurately', () => {
    assert.equal(DEVICE_PAIRING_TTL_SECONDS, 120);
    assert.equal(DEVICE_PAIRING_TTL_MS, 120_000);
    assert.equal(formatPairingCountdown(120), '02:00');
    assert.equal(formatPairingCountdown(119), '01:59');
    assert.equal(formatPairingCountdown(60), '01:00');
    assert.equal(formatPairingCountdown(5), '00:05');
    assert.equal(formatPairingCountdown(0), '00:00');
    assert.equal(formatPairingCountdown(-7), '00:00');
  });

  it('builds safe QR payload without secrets and parses both QR JSON and 8-char pairing codes', () => {
    const payload = buildDevicePairingQrPayload('pair_abc123', 'nonce_xyz789');
    const parsedObj = JSON.parse(payload);
    assert.deepEqual(Object.keys(parsedObj).sort(), ['nonce', 'pairId', 'type', 'v']);
    assert.equal(parsedObj.type, 'waqas-device-link');
    assert.equal(payload.includes('password'), false);
    assert.equal(payload.includes('token'), false);

    // Pure vector QR matrix generation works with zero DOM / Canvas dependency
    const matrix = QRCode.create(payload, { errorCorrectionLevel: 'M' });
    assert.ok(matrix.modules.size >= 21);

    const parsedQr = parseDevicePairingInput(payload);
    assert.equal(parsedQr.mode, 'qr');
    assert.equal(parsedQr.pairId, 'pair_abc123');
    assert.equal(parsedQr.nonce, 'nonce_xyz789');

    assert.equal(formatPairingCodeDisplay('k7m9p2qx'), 'K7M9-P2QX');
    assert.equal(normalizePairingCode('k7m9-p2qx'), 'K7M9P2QX');
    const parsedCode = parseDevicePairingInput('k7m9-p2qx');
    assert.equal(parsedCode.mode, 'code');
    assert.equal(parsedCode.code, 'K7M9P2QX');

    assert.throws(() => parseDevicePairingInput('{"type":"wrong"}'));
    assert.throws(() => parseDevicePairingInput('123'));
  });

  it('detects Android phones/tablets, iPhone, iPad, Windows, macOS, and Linux while keeping osType rule-safe', () => {
    const winChrome = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
    );
    assert.equal(winChrome.osType, 'Web');
    assert.equal(winChrome.browserName, 'Windows · Chrome');

    const winEdge = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0'
    );
    assert.equal(winEdge.osType, 'Web');
    assert.equal(winEdge.browserName, 'Windows · Edge');

    const macFirefox = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:127.0) Gecko/20100101 Firefox/127.0'
    );
    assert.equal(macFirefox.osType, 'Web');
    assert.equal(macFirefox.browserName, 'macOS · Firefox');

    const androidPhone = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36'
    );
    assert.equal(androidPhone.osType, 'Android');
    assert.equal(androidPhone.browserName, 'Android Phone · Chrome');

    const androidTablet = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36'
    );
    assert.equal(androidTablet.osType, 'Android');
    assert.equal(androidTablet.browserName, 'Android Tablet · Chrome');

    const ipad = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'
    );
    assert.equal(ipad.osType, 'iPhone');
    assert.equal(ipad.browserName, 'iPad · Safari');
  });
});

describe('DevicePairingService atomic 120s security & multi-device flows', () => {
  it('enforces exact 120-second server-side expiry and rejects at 00:00', () => {
    let clock = 1_700_000_000_000;
    const svc = new DevicePairingService({ ttlMs: 120_000, nowFn: () => clock });

    const created = svc.createSession({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0',
    });
    assert.equal(created.ttlSeconds, 120);
    assert.equal(created.expiresAtMs - created.serverNowMs, 120_000);
    assert.match(created.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    // At 119.999s still valid
    clock += 119_999;
    const stillOk = svc.inspect({ pairId: created.pairId, nonce: created.nonce });
    assert.equal(stillOk.ok, true);

    // At exact 120.000s immediately expired
    clock += 1;
    const expiredInspect = svc.inspect({ pairId: created.pairId, nonce: created.nonce });
    assert.equal(expiredInspect.ok, false);
    if (!expiredInspect.ok) {
      assert.equal(expiredInspect.httpStatus, 410);
      assert.equal(expiredInspect.code, 'EXPIRED');
    }

    const expiredCode = svc.inspect({ code: created.pairingCode });
    assert.equal(expiredCode.ok, false);

    const expiredPoll = svc.pollStatus(created.pairId, created.nonce);
    assert.equal(expiredPoll.body.status, 'expired');
  });

  it('cancels previous QR session on refresh/regeneration so old QR or code cannot link', () => {
    let clock = 1_700_000_000_000;
    const svc = new DevicePairingService({ ttlMs: 120_000, nowFn: () => clock });

    const first = svc.createSession({ userAgent: 'Chrome Windows' });
    clock += 15_000;
    const second = svc.createSession({
      userAgent: 'Chrome Windows',
      previousPairId: first.pairId,
      previousNonce: first.nonce,
    });

    assert.notEqual(first.pairId, second.pairId);
    assert.equal(second.expiresAtMs - second.serverNowMs, 120_000);

    const oldCheck = svc.inspect({ pairId: first.pairId, nonce: first.nonce });
    assert.equal(oldCheck.ok, false);
    if (!oldCheck.ok) assert.equal(oldCheck.code, 'CANCELLED');

    const oldCodeCheck = svc.inspect({ code: first.pairingCode });
    assert.equal(oldCodeCheck.ok, false);

    const newCheck = svc.inspect({ pairId: second.pairId, nonce: second.nonce });
    assert.equal(newCheck.ok, true);
  });

  it('prevents duplicate scans, replay attacks, and burns approved token after single claim', () => {
    let clock = 1_700_000_000_000;
    const svc = new DevicePairingService({ ttlMs: 120_000, nowFn: () => clock });

    const s = svc.createSession({ userAgent: 'Mozilla/5.0 (Macintosh) Firefox/127.0' });

    // 8-character pairing code resolves the same session
    const viaCode = svc.inspect({ code: s.pairingCode });
    assert.equal(viaCode.ok, true);
    if (viaCode.ok) assert.equal(viaCode.pairId, s.pairId);

    // First approval locks synchronously
    const lock1 = svc.beginDecision({ code: s.pairingCode });
    assert.equal(lock1.ok, true);

    // Simultaneous duplicate scan fails immediately while first is processing
    const lock2 = svc.beginDecision({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(lock2.ok, false);
    if (!lock2.ok) {
      assert.equal(lock2.httpStatus, 409);
      assert.equal(lock2.code, 'PROCESSING');
    }

    if (lock1.ok) {
      const fin = svc.finalizeApproval(lock1.session, {
        uid: 'user_owner_1',
        deviceId: 'dev_linked_desktop_1',
        emailHint: 'w***@gmail.com',
        customToken: 'signed-single-use-token',
        customTokenMode: 'custom_token',
      });
      assert.equal(fin.ok, true);
    }

    // First poll returns approval + single-use exchangeCode (never raw customToken on GET)
    const claim1 = svc.pollStatus(s.pairId, s.nonce);
    assert.equal(claim1.httpStatus, 200);
    assert.equal(claim1.body.status, 'approved');
    assert.equal(claim1.body.deviceId, 'dev_linked_desktop_1');
    assert.equal('customToken' in claim1.body, false);
    assert.equal(typeof claim1.body.exchangeCode, 'string');
    assert.ok((claim1.body.exchangeCode || '').length >= 20);

    // Second poll (replay attempt) is permanently blocked
    const claim2 = svc.pollStatus(s.pairId, s.nonce);
    assert.equal(claim2.httpStatus, 410);
    assert.equal(claim2.body.status, 'expired');
    assert.equal(claim2.body.exchangeCode, undefined);

    // Wrong exchangeCode is rejected with 403 without burning valid code
    const badExchange = svc.exchangeToken(s.pairId, s.nonce, 'wrong-code-value');
    assert.equal(badExchange.ok, false);
    if (!badExchange.ok) assert.equal(badExchange.httpStatus, 403);

    // Valid single-use exchange returns customToken exactly once
    const goodExchange = svc.exchangeToken(s.pairId, s.nonce, claim1.body.exchangeCode!);
    assert.equal(goodExchange.ok, true);
    if (goodExchange.ok) {
      assert.equal(goodExchange.customToken, 'signed-single-use-token');
      assert.equal(goodExchange.deviceId, 'dev_linked_desktop_1');
      assert.equal(goodExchange.approvedUid, 'user_owner_1');
    }

    // Replaying the same exchangeCode fails with 410
    const replayExchange = svc.exchangeToken(s.pairId, s.nonce, claim1.body.exchangeCode!);
    assert.equal(replayExchange.ok, false);
    if (!replayExchange.ok) assert.equal(replayExchange.httpStatus, 410);

    // Attempting to approve again after consume is rejected
    const replayApprove = svc.beginDecision({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(replayApprove.ok, false);
  });

  it('rejects approval atomically if expiry happens while async token signing is in flight', () => {
    let clock = 1_700_000_000_000;
    const svc = new DevicePairingService({ ttlMs: 120_000, nowFn: () => clock });

    const s = svc.createSession({ userAgent: 'Chrome Android' });
    clock += 119_500;

    const lock = svc.beginDecision({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(lock.ok, true);

    // Clock ticks past 120s while awaiting customToken signing
    clock += 600;

    if (lock.ok) {
      const fin = svc.finalizeApproval(lock.session, {
        uid: 'user_owner_1',
        deviceId: 'dev_race_test',
        emailHint: 'w***@gmail.com',
        customToken: 'should-not-be-issued',
        customTokenMode: 'custom_token',
      });
      assert.equal(fin.ok, false);
      if (!fin.ok) {
        assert.equal(fin.httpStatus, 410);
        assert.equal(fin.code, 'EXPIRED');
      }
      assert.equal(lock.session.customToken, null);
    }

    const polled = svc.pollStatus(s.pairId, s.nonce);
    assert.equal(polled.body.status, 'expired');
  });

  it('handles explicit wrong nonce safely without leaking session details', () => {
    const svc = new DevicePairingService();
    const s = svc.createSession({ userAgent: 'Edge Windows' });

    const wrongInspect = svc.inspect({ pairId: s.pairId, nonce: 'wrong-nonce' });
    assert.equal(wrongInspect.ok, false);
    if (!wrongInspect.ok) assert.equal(wrongInspect.httpStatus, 404);

    const wrongCancel = svc.cancelSession(s.pairId, 'wrong-nonce');
    assert.equal(wrongCancel.cancelled, false);

    // Original valid session remains unaffected
    const validInspect = svc.inspect({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(validInspect.ok, true);
  });

  it('propagates non-secret customTokenUnavailableReason for owner_reauth_required modes', () => {
    const svc = new DevicePairingService();

    // Case 1: disabled_by_env
    const s1 = svc.createSession({ userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-A546B) Chrome/126.0 Mobile' });
    const lock1 = svc.beginDecision({ pairId: s1.pairId, nonce: s1.nonce });
    assert.equal(lock1.ok, true);
    if (lock1.ok) {
      const fin1 = svc.finalizeApproval(lock1.session, {
        uid: 'owner_uid_1',
        deviceId: 'dev_second_phone_1',
        emailHint: 'w***@gmail.com',
        customToken: null,
        customTokenMode: 'owner_reauth_required',
        customTokenUnavailableReason: 'disabled_by_env',
      });
      assert.equal(fin1.ok, true);
    }
    const poll1 = svc.pollStatus(s1.pairId, s1.nonce);
    assert.equal(poll1.httpStatus, 200);
    assert.equal(poll1.body.status, 'approved');
    assert.equal(poll1.body.deviceId, 'dev_second_phone_1');
    assert.equal(poll1.body.exchangeCode, null);
    assert.equal(poll1.body.customTokenMode, 'owner_reauth_required');
    assert.equal(poll1.body.customTokenUnavailableReason, 'disabled_by_env');

    // Case 2: iam_sign_blob_error
    const s2 = svc.createSession({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5) Safari/604.1' });
    const lock2 = svc.beginDecision({ code: s2.pairingCode });
    assert.equal(lock2.ok, true);
    if (lock2.ok) {
      const fin2 = svc.finalizeApproval(lock2.session, {
        uid: 'owner_uid_1',
        deviceId: 'dev_second_phone_2',
        emailHint: 'w***@gmail.com',
        customToken: null,
        customTokenMode: 'owner_reauth_required',
        customTokenUnavailableReason: 'iam_sign_blob_error',
      });
      assert.equal(fin2.ok, true);
    }
    const poll2 = svc.pollStatus(s2.pairId, s2.nonce);
    assert.equal(poll2.httpStatus, 200);
    assert.equal(poll2.body.status, 'approved');
    assert.equal(poll2.body.deviceId, 'dev_second_phone_2');
    assert.equal(poll2.body.customTokenUnavailableReason, 'iam_sign_blob_error');

    // Replay of both sessions must fail
    assert.equal(svc.pollStatus(s1.pairId, s1.nonce).httpStatus, 410);
    assert.equal(svc.pollStatus(s2.pairId, s2.nonce).httpStatus, 410);
  });

  it('preserves requestedDeviceId on inspect to prevent duplicate registrations on re-link', () => {
    const svc = new DevicePairingService();
    const s = svc.createSession({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0',
      requestedDeviceId: 'dev_windows_persistent_01',
    });
    const inspected = svc.inspect({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(inspected.ok, true);
    if (inspected.ok) {
      assert.equal(inspected.requestedDeviceId, 'dev_windows_persistent_01');
      assert.equal(inspected.browserName, 'Windows · Chrome');
    }

    const ipadDesktopMode = detectFriendlyDeviceMeta(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
      undefined,
      undefined,
      5
    );
    assert.equal(ipadDesktopMode.osType, 'iPhone');
    assert.equal(ipadDesktopMode.browserName, 'iPad · Safari');
  });

  it('expires exchangeCode after 60s and refuses late custom token claim', () => {
    let clock = 1_700_000_000_000;
    const svc = new DevicePairingService({ ttlMs: 120_000, nowFn: () => clock });
    const s = svc.createSession({ userAgent: 'Chrome Windows' });
    const lock = svc.beginDecision({ pairId: s.pairId, nonce: s.nonce });
    assert.equal(lock.ok, true);
    if (lock.ok) {
      assert.equal(
        svc.finalizeApproval(lock.session, {
          uid: 'owner_uid',
          deviceId: 'dev_win_late',
          emailHint: 'w***@gmail.com',
          customToken: 'token-to-expire',
          customTokenMode: 'custom_token',
        }).ok,
        true
      );
    }
    const polled = svc.pollStatus(s.pairId, s.nonce);
    assert.equal(polled.httpStatus, 200);
    assert.ok(polled.body.exchangeCode);

    clock += 60_000;
    const lateExchange = svc.exchangeToken(s.pairId, s.nonce, polled.body.exchangeCode!);
    assert.equal(lateExchange.ok, false);
    if (!lateExchange.ok) assert.equal(lateExchange.httpStatus, 410);
  });

  it('completes two-session pairing end-to-end with QR payload and rejects stale code reuse', () => {
    const svc = new DevicePairingService();

    // Device B (unauthenticated secondary phone) creates pairing session & renders QR payload
    const deviceBSession = svc.createSession({
      userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36',
    });
    const qrPayload = buildDevicePairingQrPayload(deviceBSession.pairId, deviceBSession.nonce);

    // Device A (authenticated primary phone) scans QR payload & parses it
    const parsedQr = parseDevicePairingInput(qrPayload);
    assert.equal(parsedQr.mode, 'qr');
    assert.equal(parsedQr.pairId, deviceBSession.pairId);
    assert.equal(parsedQr.nonce, deviceBSession.nonce);

    // Device A inspects scanned QR details
    const inspected = svc.inspect({ pairId: parsedQr.pairId, nonce: parsedQr.nonce });
    assert.equal(inspected.ok, true);
    if (inspected.ok) {
      assert.equal(inspected.osType, 'Android');
      assert.equal(inspected.status, 'pending');
    }

    // Device B polls while pending -> stays pending
    const pendingPoll = svc.pollStatus(deviceBSession.pairId, deviceBSession.nonce);
    assert.equal(pendingPoll.httpStatus, 200);
    assert.equal(pendingPoll.body.status, 'pending');

    // Device A approves linking for a unique deviceId distinct from primary device
    const primaryDeviceId = 'dev_primary_phone_01';
    const linkedDeviceId = 'dev_secondary_phone_02';
    assert.notEqual(primaryDeviceId, linkedDeviceId);

    const lock = svc.beginDecision({ pairId: parsedQr.pairId, nonce: parsedQr.nonce });
    assert.equal(lock.ok, true);
    if (lock.ok) {
      const fin = svc.finalizeApproval(lock.session, {
        uid: 'user_waqas_main',
        deviceId: linkedDeviceId,
        emailHint: 'w***@gmail.com',
        customToken: null,
        customTokenMode: 'owner_reauth_required',
        customTokenUnavailableReason: 'disabled_by_env',
      });
      assert.equal(fin.ok, true);
    }

    // Device B claims approval once and adopts the exact linkedDeviceId
    const claimed = svc.pollStatus(deviceBSession.pairId, deviceBSession.nonce);
    assert.equal(claimed.httpStatus, 200);
    assert.equal(claimed.body.status, 'approved');
    assert.equal(claimed.body.deviceId, linkedDeviceId);
    assert.equal(claimed.body.approvedUid, 'user_waqas_main');

    // Code and QR are now permanently consumed (cannot be re-used by a 3rd phone)
    assert.equal(svc.inspect({ code: deviceBSession.pairingCode }).ok, false);
    assert.equal(svc.inspect({ pairId: parsedQr.pairId, nonce: parsedQr.nonce }).ok, false);
    assert.equal(svc.pollStatus(deviceBSession.pairId, deviceBSession.nonce).httpStatus, 410);
  });
});
