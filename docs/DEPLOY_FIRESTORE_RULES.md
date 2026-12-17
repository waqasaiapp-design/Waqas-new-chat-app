# Deploying Firestore rules (manual, safe)

Rules are NOT deployed by Railway. `firestore.rules` in this repo changes only the `statuses` collection
(media URL validation, 36h expiry cap, viewer records). No data is touched.

1. Back up what is live now: Firebase Console -> Firestore Database -> Rules -> copy the text into a file
   (or `firebase firestore:rules:get` is not available; use the console copy). A copy of the previous
   repository rules is in `docs/firestore.rules.backup-main-6ae6d71`.
2. Deploy rules only (never the database): `firebase deploy --only firestore:rules --project gen-lang-client-0562055191`.
   The database id used by the app is in `firebase-applet-config.json` (`firestoreDatabaseId`); make sure
   `firebase.json` targets that database, or paste `firestore.rules` into the console for that database.
3. Roll back by pasting the backup text back into the Rules tab and publishing.
