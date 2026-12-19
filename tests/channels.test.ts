import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildChannelNotifyDedupeKey,
  buildChannelShareUrl,
  buildUpdatedPollCounts,
  canUserPublishToChannel,
  computePollPercentages,
  computeUpdatedReactionMap,
  extractChannelInviteCode,
  filterChannelsByQueryAndCategory,
  formatChannelPostPreview,
  formatFollowerCount,
  generateChannelId,
  generateChannelInviteCode,
  generateChannelPostId,
  sanitizeChannelMediaUrl,
} from '../src/lib/channelUtils';
import type { Channel } from '../src/types/channel';

function makeChannel(overrides: Partial<Channel>): Channel {
  return {
    channelId: generateChannelId(),
    name: 'Tech Updates',
    nameLower: 'tech updates',
    description: 'Latest software news',
    photoUrl: '',
    category: 'tech',
    visibility: 'public',
    inviteCode: generateChannelInviteCode(),
    inviteEnabled: true,
    ownerUid: 'owner_a',
    followerCount: 1,
    postCount: 0,
    totalReactions: 0,
    totalPollVotes: 0,
    lastPostPreview: '',
    lastPostAt: null,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

test('channel IDs and invite codes match Firestore safe pattern', () => {
  const chId = generateChannelId();
  const postId = generateChannelPostId();
  const code = generateChannelInviteCode();
  assert.match(chId, /^[a-zA-Z0-9_-]{8,128}$/);
  assert.match(postId, /^[a-zA-Z0-9_-]{8,128}$/);
  assert.match(code, /^[a-zA-Z0-9_-]{12}$/);
});

test('share URL builder and invite code extractor handle links, raw codes, and invalid inputs', () => {
  const url = buildChannelShareUrl('AbCdEf123456', 'https://waqas.example');
  assert.equal(url, 'https://waqas.example/?channel=AbCdEf123456');
  assert.equal(extractChannelInviteCode(url), 'AbCdEf123456');
  assert.equal(extractChannelInviteCode('?channel=XyZ987654321'), 'XyZ987654321');
  assert.equal(extractChannelInviteCode('XyZ987654321'), 'XyZ987654321');
  assert.equal(extractChannelInviteCode('bad'), '');
  assert.equal(extractChannelInviteCode('javascript:alert(1)'), '');
});

test('search and category filter matches name, description, and category', () => {
  const list = [
    makeChannel({ name: 'Waqas Tech', nameLower: 'waqas tech', category: 'tech', description: 'AI & apps' }),
    makeChannel({ name: 'Daily News', nameLower: 'daily news', category: 'news', description: 'World updates' }),
  ];
  assert.equal(filterChannelsByQueryAndCategory(list, '', 'all').length, 2);
  assert.equal(filterChannelsByQueryAndCategory(list, '', 'news').length, 1);
  assert.equal(filterChannelsByQueryAndCategory(list, 'apps', 'all').length, 1);
  assert.equal(filterChannelsByQueryAndCategory(list, 'missing', 'all').length, 0);
});

test('reaction map transitions add, switch, remove, and never go negative', () => {
  const added = computeUpdatedReactionMap(undefined, null, '👍');
  assert.equal(added.map['👍'], 1);
  assert.equal(added.delta, 1);

  const switched = computeUpdatedReactionMap(added.map, '👍', '❤️');
  assert.equal(switched.map['👍'], 0);
  assert.equal(switched.map['❤️'], 1);
  assert.equal(switched.delta, 0);

  const removed = computeUpdatedReactionMap(switched.map, '❤️', null);
  assert.equal(removed.map['❤️'], 0);
  assert.equal(removed.delta, -1);

  const clamped = computeUpdatedReactionMap({}, '🔥', null);
  assert.equal(clamped.map['🔥'], 0);
});

test('poll counts and percentages enforce single vs multiple choice and valid option bounds', () => {
  const single = buildUpdatedPollCounts([1, 2, 0], 3, [0, 2, 99], false);
  assert.deepEqual(single, [2, 2, 0]);

  const multi = buildUpdatedPollCounts([1, 0, 0], 3, [0, 2, 2, -1], true);
  assert.deepEqual(multi, [2, 0, 1]);

  assert.deepEqual(computePollPercentages([0, 0], 0), [0, 0]);
  assert.deepEqual(computePollPercentages([1, 3], 4), [25, 75]);
});

test('publish permission strictly restricts ordinary followers and guests', () => {
  assert.equal(canUserPublishToChannel('owner_a', 'owner_a', false), true);
  assert.equal(canUserPublishToChannel('admin_b', 'owner_a', true), true);
  assert.equal(canUserPublishToChannel('follower_c', 'owner_a', false), false);
  assert.equal(canUserPublishToChannel(null, 'owner_a', false), false);
});

test('media URL sanitizer blocks unsafe schemes and preserves safe URLs', () => {
  assert.equal(sanitizeChannelMediaUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeChannelMediaUrl('data:text/html,<script>'), '');
  assert.equal(sanitizeChannelMediaUrl('/api/media/chat/u1/file.jpg'), '/api/media/chat/u1/file.jpg');
  assert.equal(
    sanitizeChannelMediaUrl('https://res.cloudinary.com/demo/image/upload/v1/test.jpg'),
    'https://res.cloudinary.com/demo/image/upload/v1/test.jpg'
  );
});

test('notification dedupe key, follower formatting, and post previews behave consistently', () => {
  assert.equal(buildChannelNotifyDedupeKey('ch1', 'p1', 'u1'), 'ch1:p1:u1');
  assert.equal(formatFollowerCount(999), '999');
  assert.equal(formatFollowerCount(1250), '1.3K');
  assert.equal(formatFollowerCount(2_000_000), '2M');
  assert.equal(formatChannelPostPreview({ type: 'text', text: 'Hello followers' }), 'Hello followers');
  assert.equal(formatChannelPostPreview({ type: 'image', text: 'Banner' }), '📷 Banner');
  assert.equal(formatChannelPostPreview({ type: 'video' }), '🎥 Video');
  assert.equal(formatChannelPostPreview({ type: 'voice' }), '🎤 Voice update');
  assert.equal(formatChannelPostPreview({ type: 'poll', pollQuestion: 'Best day?' }), '📊 Best day?');
  assert.equal(formatChannelPostPreview({ type: 'sticker', stickerEmoji: '🔥' }), '🔥 Sticker');
});
