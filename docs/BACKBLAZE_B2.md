# Backblaze B2 media storage

New uploads (photos, videos, chat attachments, Status, profile photos, WAQAS SHARE online relay) go to Backblaze B2
through its S3-compatible API when all five variables are set on the Railway service:

| Variable | Example (not real) |
|---|---|
| `B2_KEY_ID` | 25 hex chars, e.g. `005a1b2c3d4e5f60000000001` |
| `B2_APPLICATION_KEY` | secret shown once when the key is created |
| `B2_BUCKET_NAME` | `waqas-chat-media` |
| `B2_ENDPOINT` | `https://s3.us-west-004.backblazeb2.com` |
| `B2_REGION` | `us-west-004` |

Recommended: `MEDIA_HMAC_SECRET` (fixed random string) so saved media links survive key rotation.
Optional: `B2_MAX_UPLOAD_MB` (default 2048, max 5120), `MEDIA_STORAGE_PROVIDER=auto|b2|cloudinary`.

## How it works
- Small files: one request to `/api/media/upload`, held in memory, written to B2.
- Large files: `/api/media/b2/upload/{init,part,status,complete}`. The browser sends 8 MB parts; the server forwards each
  to B2 `UploadPart` (memory only, nothing on Railway disk). Progress, 5 retries with backoff, and resume
  (B2 `ListParts`) are built in. Part size grows automatically so a file never needs more than 10,000 parts.
- Delivery: messages store `/api/media/b2/<token>?sig=...`; each view redirects to a 1-hour signed B2 URL, so the
  bucket stays private and video seeking is served by B2.
- Cloudinary keeps working: existing `res.cloudinary.com` URLs are untouched, and Cloudinary is used for new
  uploads when B2 is not configured or `MEDIA_STORAGE_PROVIDER=cloudinary`.

## Limits (verified against Backblaze docs)
B2 S3 API: part size 5 MB to 5 GB, up to 10,000 parts, object up to 10 TB. The app caps a file at `B2_MAX_UPLOAD_MB`.
Cloudinary free plan: about 10 MB per image, 100 MB per video (`CLOUDINARY_MAX_*_MB` override on paid plans).
Backblaze account storage/transfer is billed or capped per your plan.

## Recommended bucket setup
Private bucket; key restricted to that bucket with read/write/list/delete. Add a lifecycle rule to delete unfinished
large files after 1 day (abandoned multipart uploads).

## Self-test (prints PASS/FAIL only, no secrets)
`railway run npx tsx scripts/b2-check.ts`
