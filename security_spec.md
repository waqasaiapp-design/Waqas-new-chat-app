# WAQAS CHAT Security Specification (Payload-First TDD)

## 1. Data Invariants
1. **Verified Identity Gate**: No user may read or write application data unless authenticated AND verified (`email_verified == true` or `sign_in_provider == 'phone'`).
2. **PII Isolation**: Private contact fields (`email`, `phoneNumber`, `pinHash`) live exclusively under `/users/{userId}/private/{docId}` and are readable/writable only by `request.auth.uid == userId`. Saved contact lists under `/users/{userId}/contacts/{contactUid}` remain owner-only; per-viewer presence visibility uses non-PII `/users/{userId}/allowedViewers/{viewerUid}` (`allow get` only by owner or `viewerUid`).
3. **Unique Username & Identity**: Usernames (`/usernames/{usernameLower}`), emails (`/emailRegistry/{emailHash}`), and phone numbers (`/phoneRegistry/{phoneHash}`) cannot be overwritten or hijacked by another UID.
4. **Conversation Membership Master Gate**: Access to `/conversations/{convId}` and `/conversations/{convId}/messages/{messageId}` is strictly gated by existence of `/conversations/{convId}/members/{request.auth.uid}`.
5. **Sender Integrity**: Messages and calls must record `senderId == request.auth.uid` / `callerId == request.auth.uid`.
6. **Terminal Call Locking**: Once a call transitions to `ended`, `missed`, or `rejected`, no further mutations are allowed.
7. **Server-Enforced Timestamps**: `createdAt`, `updatedAt`, `joinedAt`, `viewedAt`, and `startedAt` must equal `request.time`.
8. **Status Privacy & Mutual Block Gate**: `/statuses/{statusId}` reads and `/statuses/{statusId}/viewers/{viewerUid}` receipts are restricted to the status owner or allowed non-blocked audience members matching `privacyMode` (`everyone`, `contacts`, `except`, `only`) and `visibleTo`/`allowedViewers`/`includedUids`.

## 2. Adversarial "Dirty Dozen" Payloads (All Expected: PERMISSION_DENIED)
1. **Unverified Email Write**: Creating `/users/{uid}` when `request.auth.token.email_verified == false` and provider is `password`.
2. **PII Cross-Read**: User B attempting `get(/users/{userA}/private/info)` to read User A's email/phone.
3. **Username Hijack**: User B attempting `create(/usernames/waqas)` when `usernames/waqas` already exists for User A.
4. **UID Spoofing on Profile**: User B attempting `create(/users/{userB})` with `uid: userA`.
5. **Shadow Field Injection**: Sending `isAdmin: true` or `verifiedBadge: true` inside `/users/{uid}` update.
6. **Message Eavesdrop**: Non-member User C calling `list(/conversations/{convId}/messages)`.
7. **Message Sender Spoofing**: Member A creating a message with `senderId: memberB`.
8. **Admin-Only Group Bypass**: Non-admin member posting to a group where `onlyAdminsPost == true`.
9. **Member Role Escalation**: Non-admin group member updating their `/conversations/{convId}/members/{uid}` doc to `role: 'admin'`.
10. **Terminal Call Mutation**: Modifying `durationSec` or `status` on a call record whose status is already `'ended'`.
11. **Oversized ID Poisoning**: Creating a document with a 300-character ID or invalid characters (`../etc`).
12. **Blanket Collection Scrape**: Attempting `list(/calls)` without a query scoping `request.auth.uid in resource.data.participantIds`.
