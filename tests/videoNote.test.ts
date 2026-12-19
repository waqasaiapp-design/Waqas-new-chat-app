import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildVideoNoteFilename,
  formatVideoNoteDuration,
  isVideoNoteMessage,
  normalizeVideoMime,
  VIDEO_NOTE_MAX_SECONDS,
  videoNotePosterUrl,
} from '../src/lib/videoNoteUtils.ts';

test('VIDEO_NOTE_MAX_SECONDS is 60 seconds', () => {
  assert.equal(VIDEO_NOTE_MAX_SECONDS, 60);
});

test('isVideoNoteMessage distinguishes circular video notes from regular videos', () => {
  assert.equal(isVideoNoteMessage({ type: 'video', mediaName: 'video-note-12345.webm' }), true);
  assert.equal(isVideoNoteMessage({ type: 'video', mediaName: 'video-note-999.mp4' }), true);
  assert.equal(isVideoNoteMessage({ type: 'video', mediaName: 'clip.mp4' }), false);
  assert.equal(isVideoNoteMessage({ type: 'voice', mediaName: 'video-note-123.webm' }), false);
  assert.equal(isVideoNoteMessage({ type: 'video' }), false);
});

test('buildVideoNoteFilename and normalizeVideoMime handle codecs cleanly', () => {
  assert.equal(normalizeVideoMime('video/webm;codecs=vp8,opus'), 'video/webm');
  assert.equal(normalizeVideoMime('video/mp4;codecs=avc1,mp4a.40.2'), 'video/mp4');
  assert.equal(normalizeVideoMime('application/octet-stream', 'mp4'), 'video/mp4');
  assert.equal(buildVideoNoteFilename('video/mp4;codecs=avc1', 1700000000000), 'video-note-1700000000000.mp4');
  assert.equal(buildVideoNoteFilename('video/webm;codecs=vp9,opus', 1700000000000), 'video-note-1700000000000.webm');
});

test('videoNotePosterUrl builds square Cloudinary thumbnails without conflicting transforms', () => {
  assert.equal(
    videoNotePosterUrl('https://res.cloudinary.com/demo/video/upload/f_mp4,vc_h264/v123/waqas-chat/chat/u1/note.mp4'),
    'https://res.cloudinary.com/demo/video/upload/so_0,w_480,h_480,c_fill,f_jpg/v123/waqas-chat/chat/u1/note.jpg'
  );
  assert.equal(
    videoNotePosterUrl('https://res.cloudinary.com/demo/video/upload/v123/waqas-chat/chat/u1/note.webm'),
    'https://res.cloudinary.com/demo/video/upload/so_0,w_480,h_480,c_fill,f_jpg/v123/waqas-chat/chat/u1/note.jpg'
  );
  assert.equal(videoNotePosterUrl('/api/media/local-video.webm'), '');
  assert.equal(videoNotePosterUrl(''), '');
});

test('formatVideoNoteDuration formats mm:ss safely', () => {
  assert.equal(formatVideoNoteDuration(0), '0:00');
  assert.equal(formatVideoNoteDuration(9), '0:09');
  assert.equal(formatVideoNoteDuration(60), '1:00');
  assert.equal(formatVideoNoteDuration(undefined), '0:00');
  assert.equal(formatVideoNoteDuration(-5), '0:00');
});
