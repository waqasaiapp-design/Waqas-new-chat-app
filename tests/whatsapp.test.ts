import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildGatewayInviteUrl,
  buildWhatsAppSendUrl,
  buildWhatsAppShareTextUrl,
  formatWhatsAppPhone,
  getRemaining24hWindowLabel,
  isInside24hWindow,
  normalizeRoutingCode,
  normalizeWhatsAppPhone,
  parseRoutingCommandFromText,
  safeMediaFilename,
  validateWhatsAppTemplateInput,
  WHATSAPP_24H_WINDOW_MS,
} from '../src/lib/whatsappUtils';
import { WhatsAppBridgeService } from '../server/whatsappService';

describe('WhatsApp phone, routing code & official link helpers', () => {
  it('normalizes international and local Pakistani numbers safely', () => {
    assert.deepEqual(normalizeWhatsAppPhone('+92 300 1234567'), {
      valid: true,
      digits: '923001234567',
      e164: '+923001234567',
    });
    assert.deepEqual(normalizeWhatsAppPhone('0300-1234567'), {
      valid: true,
      digits: '923001234567',
      e164: '+923001234567',
    });
    assert.deepEqual(normalizeWhatsAppPhone('00971501234567'), {
      valid: true,
      digits: '971501234567',
      e164: '+971501234567',
    });
    assert.equal(normalizeWhatsAppPhone('12345').valid, false);
    assert.equal(normalizeWhatsAppPhone('').valid, false);
  });

  it('formats normalized digits cleanly', () => {
    assert.equal(formatWhatsAppPhone('923001234567'), '+92 300 1234567');
    assert.equal(formatWhatsAppPhone('14155551234'), '+1 415 555 1234');
  });

  it('builds official wa.me and share URLs with URL encoding', () => {
    assert.equal(
      buildWhatsAppSendUrl('+92 300 1234567', 'Assalam o Alaikum & Welcome!'),
      'https://wa.me/923001234567?text=Assalam%20o%20Alaikum%20%26%20Welcome!'
    );
    assert.equal(buildWhatsAppSendUrl('invalid', 'hi'), null);
    assert.equal(
      buildWhatsAppShareTextUrl('Hello WAQAS CHAT'),
      'https://api.whatsapp.com/send?text=Hello%20WAQAS%20CHAT'
    );
  });

  it('parses routing commands and builds gateway invite URLs', () => {
    assert.equal(normalizeRoutingCode('wc-ahmed').code, 'WC-AHMED');
    assert.equal(normalizeRoutingCode('a').valid, false);
    assert.deepEqual(parseRoutingCommandFromText('START WC-7K9P Assalam o Alaikum'), {
      routingCode: 'WC-7K9P',
      remainingText: 'Assalam o Alaikum',
    });
    assert.deepEqual(parseRoutingCommandFromText('#ALI Hello'), {
      routingCode: 'ALI',
      remainingText: 'Hello',
    });
    assert.equal(
      buildGatewayInviteUrl('+92 300 0001111', 'WC-7K9P'),
      'https://wa.me/923000001111?text=START%20WC-7K9P'
    );
  });

  it('tracks Meta 24-hour customer service window accurately', () => {
    const now = 1_700_000_000_000;
    assert.equal(isInside24hWindow(null, now), false);
    assert.equal(isInside24hWindow(now - 2 * 3600_000, now), true);
    assert.equal(isInside24hWindow(now - WHATSAPP_24H_WINDOW_MS - 1000, now), false);
    assert.equal(getRemaining24hWindowLabel(now - 22 * 3600_000, now), '2h 0m');
    assert.equal(getRemaining24hWindowLabel(now - WHATSAPP_24H_WINDOW_MS - 5000, now), null);
  });

  it('validates template names and language codes', () => {
    assert.equal(validateWhatsAppTemplateInput('hello_world', 'en_US').valid, true);
    assert.equal(validateWhatsAppTemplateInput('Order Update!', 'en_US').valid, false);
    assert.equal(validateWhatsAppTemplateInput('hello_world', 'invalid').valid, false);
  });

  it('sanitizes filenames for native media sharing', () => {
    assert.equal(safeMediaFilename('my/bad:file?.pdf', 'application/pdf'), 'my_bad_file_.pdf');
    assert.equal(safeMediaFilename('', 'image/png'), 'waqas-photo.png');
    assert.equal(safeMediaFilename('', 'video/mp4'), 'waqas-video.mp4');
  });
});

describe('WhatsAppBridgeService Cross-App Messaging Gateway', () => {
  it('fails closed when Meta credentials are missing and never leaks secrets', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const status = svc.getConfigStatus('uid-owner', {});
    assert.equal(status.configured, false);
    assert.equal(status.connected, false);
    assert.ok(status.missingVars.includes('WHATSAPP_ACCESS_TOKEN'));
    assert.ok(status.missingVars.includes('WHATSAPP_APP_SECRET'));
    assert.equal(svc.verifyWebhookChallenge('subscribe', 'any', '123', {}).status, 503);
    assert.equal(svc.verifyWebhookSignature(Buffer.from('{}'), 'sha256=deadbeef', {}).ok, false);
  });

  it('verifies Meta webhook challenge token and HMAC-SHA256 signature', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const env = {
      WHATSAPP_VERIFY_TOKEN: 'verify-secret-token',
      WHATSAPP_APP_SECRET: 'meta-app-secret-123',
    };
    assert.deepEqual(
      svc.verifyWebhookChallenge('subscribe', 'verify-secret-token', 'chal-42', env),
      { status: 200, body: 'chal-42' }
    );
    assert.equal(svc.verifyWebhookChallenge('subscribe', 'wrong', 'chal-42', env).status, 403);

    const payload = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account' }));
    const goodSig =
      'sha256=' + crypto.createHmac('sha256', env.WHATSAPP_APP_SECRET).update(payload).digest('hex');
    assert.equal(svc.verifyWebhookSignature(payload, goodSig, env).ok, true);
    assert.equal(svc.verifyWebhookSignature(Buffer.from('tampered'), goodSig, env).ok, false);
    assert.equal(svc.verifyWebhookSignature(payload, 'sha256=00', env).ok, false);
  });

  it('routes WhatsApp-only messages via START code strictly to matching WAQAS CHAT user and isolates others', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const regB = svc.updateUserRegistration('user-b', {
      routingCode: 'WC-BILAL',
      displayLabel: 'Bilal',
      ownWhatsAppPhone: '+923001110002',
    });
    assert.equal(regB.ok, true);

    // Duplicate routing code or private number claimed by another user MUST fail with 409
    assert.equal(
      svc.updateUserRegistration('user-c', { routingCode: 'WC-BILAL' }).statusCode,
      409
    );
    assert.equal(
      svc.updateUserRegistration('user-c', { ownWhatsAppPhone: '+923001110002' }).statusCode,
      409
    );

    const env = {};
    const summary = svc.processWebhookPayload(
      {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ wa_id: '923005556667', profile: { name: 'Person A' } }],
                  messages: [
                    {
                      id: 'wamid.route.1',
                      from: '923005556667',
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: 'text',
                      text: { body: 'START WC-BILAL Salam Bilal!' },
                    },
                    {
                      id: 'wamid.route.2',
                      from: '923005556667',
                      timestamp: String(Math.floor(Date.now() / 1000) + 1),
                      type: 'image',
                      image: { id: 'media-photo-77', mime_type: 'image/jpeg', caption: 'Photo' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      env
    );

    assert.equal(summary.processedMessages, 2);
    assert.equal(summary.incomingEvents[0].ownerUid, 'user-b');
    assert.equal(summary.incomingEvents[0].preview, 'Salam Bilal!');
    assert.equal(summary.incomingEvents[1].ownerUid, 'user-b');

    // User B sees conversation & media; User C MUST NOT
    assert.equal(svc.listConversationsForUser('user-b').length, 1);
    assert.equal(svc.listConversationsForUser('user-c').length, 0);
    assert.equal(svc.getMessagesForUser('user-b', '923005556667').ok, true);
    assert.equal(svc.getMessagesForUser('user-c', '923005556667').statusCode, 403);
    assert.equal(svc.canUserAccessMedia('user-b', 'media-photo-77'), true);
    assert.equal(svc.canUserAccessMedia('user-c', 'media-photo-77'), false);

    // User C cannot hijack Person A's linked number
    assert.equal(
      svc.linkExternalContact('user-c', { phone: '+923005556667', displayName: 'Hijack' })
        .statusCode,
      409
    );
  });

  it('queues messages without routing code as unrouted for gateway admin only', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const env = {};
    svc.updateUserRegistration('user-z', { routingCode: 'WC-ZAIN', displayLabel: 'Zain' });

    const res = svc.processWebhookPayload(
      {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ wa_id: '923009990001', profile: { name: 'Unknown Sender' } }],
                  messages: [
                    {
                      id: 'wamid.unrouted.1',
                      from: '923009990001',
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: 'text',
                      text: { body: 'Hello without code' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      env
    );
    assert.equal(res.incomingEvents[0].ownerUid, null);
    assert.equal(svc.listConversationsForUser('user-z').length, 0);

    const adminEnv = { WHATSAPP_OWNER_UID: 'admin-1' };
    assert.equal(svc.listUnroutedConversationsForAdmin('admin-1', adminEnv).length, 1);
    assert.equal(svc.listUnroutedConversationsForAdmin('user-z', adminEnv).length, 0);

    const assigned = svc.assignUnroutedConversation('admin-1', '923009990001', 'WC-ZAIN', adminEnv);
    assert.equal(assigned.ok, true);
    assert.equal(svc.listConversationsForUser('user-z').length, 1);
  });

  it('deduplicates webhook retries and never regresses delivery status', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const env = { WHATSAPP_OWNER_UID: 'admin-owner' };
    const incomingPayload = {
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: '923001112233', profile: { name: 'Bilal' } }],
                messages: [
                  {
                    id: 'wamid.test.1',
                    from: '923001112233',
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: 'text',
                    text: { body: 'Salam!' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    assert.equal(svc.processWebhookPayload(incomingPayload, env).processedMessages, 1);
    const retry = svc.processWebhookPayload(incomingPayload, env);
    assert.equal(retry.processedMessages, 0);
    assert.equal(retry.ignoredDuplicates, 1);

    const statusRead = svc.processWebhookPayload(
      {
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [{ id: 'wamid.test.1', status: 'read', timestamp: '100' }],
                },
              },
            ],
          },
        ],
      },
      env
    );
    assert.equal(statusRead.processedStatuses, 1);
    assert.equal(statusRead.statusEvents[0].ownerUid, 'admin-owner');

    svc.processWebhookPayload(
      {
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    { id: 'wamid.test.1', status: 'sent', timestamp: '101' },
                    { id: 'wamid.test.1', status: 'failed', timestamp: '102' },
                  ],
                },
              },
            ],
          },
        ],
      },
      env
    );
    const msgs = svc.getMessagesForUser('admin-owner', '923001112233', env).messages;
    assert.equal(msgs[0].status, 'read');
  });

  it('rejects free-form Business API text outside Meta 24h window', async () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    svc.linkExternalContact('user-a', { phone: '+923009998877', displayName: 'Test Contact' });
    const res = await svc.sendTextMessage(
      { senderUid: 'user-a', to: '+923009998877', text: 'Hello outside window' },
      {
        WHATSAPP_ACCESS_TOKEN: 'token',
        WHATSAPP_PHONE_NUMBER_ID: '123456',
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 409);
    assert.equal(res.code, 'window_closed');
  });

  it('supports WHATSAPP_WEBHOOK_VERIFY_TOKEN fallback alias for webhook verification', () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const env = { WHATSAPP_WEBHOOK_VERIFY_TOKEN: 'alias-verify-token' };
    assert.deepEqual(
      svc.verifyWebhookChallenge('subscribe', 'alias-verify-token', 'chal-99', env),
      { status: 200, body: 'chal-99' }
    );
    assert.equal(svc.verifyWebhookChallenge('subscribe', 'wrong', 'chal-99', env).status, 403);
  });

  it('rejects sendTemplateMessage when target phone is linked to another user', async () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    svc.linkExternalContact('user-owner', { phone: '+923007778899', displayName: 'Owner Contact' });
    const res = await svc.sendTemplateMessage(
      {
        senderUid: 'user-other',
        to: '+923007778899',
        templateName: 'hello_world',
        languageCode: 'en_US',
      },
      {
        WHATSAPP_ACCESS_TOKEN: 'token',
        WHATSAPP_PHONE_NUMBER_ID: '123456',
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.code, 'forbidden_owner');
  });

  it('persists status failed with Meta error details when sendTextMessage or sendTemplateMessage fails', async () => {
    const svc = new WhatsAppBridgeService({ persist: false });
    const env = {
      WHATSAPP_ACCESS_TOKEN: 'expired-token',
      WHATSAPP_PHONE_NUMBER_ID: '123456',
    };

    // Seed an incoming message so the 24h customer service window is open for user-sender
    svc.updateUserRegistration('user-sender', { routingCode: 'WC-SEND', displayLabel: 'Sender' });
    svc.processWebhookPayload(
      {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ wa_id: '923004445566', profile: { name: 'Receiver' } }],
                  messages: [
                    {
                      id: 'wamid.in.open',
                      from: '923004445566',
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: 'text',
                      text: { body: 'START WC-SEND Hi' },
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
      env
    );

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: 'Error validating access token: Session has expired',
            code: 190,
          },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } }
      )) as typeof fetch;

    try {
      const textRes = await svc.sendTextMessage(
        { senderUid: 'user-sender', to: '+923004445566', text: 'Reply test' },
        env
      );
      assert.equal(textRes.ok, false);
      assert.equal(textRes.statusCode, 502);
      assert.equal(textRes.message?.status, 'failed');
      assert.match(textRes.message?.errorMessage || '', /Session has expired/i);

      const tplRes = await svc.sendTemplateMessage(
        {
          senderUid: 'user-sender',
          to: '+923004445566',
          templateName: 'hello_world',
          languageCode: 'en_US',
        },
        env
      );
      assert.equal(tplRes.ok, false);
      assert.equal(tplRes.statusCode, 502);
      assert.equal(tplRes.message?.status, 'failed');
      assert.match(tplRes.message?.errorMessage || '', /Session has expired/i);

      const stored = svc.getMessagesForUser('user-sender', '923004445566', env).messages;
      const failedOnes = stored.filter((m) => m.status === 'failed');
      assert.equal(failedOnes.length, 2);
      assert.equal(stored.some((m) => m.direction === 'outgoing' && m.status === 'sent'), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

