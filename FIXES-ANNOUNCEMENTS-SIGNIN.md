# Fixes: announcements not saving, and sign-in on a flaky connection

## What to upload (only these two matter)
- `admin/admin.js`  (the fix)
- `admin/diagnose.html`  (a troubleshooting page; delete it again when you are done)
No database (SQL) change is needed. The other files in this zip are tests; uploading them is optional.

## 1. Announcements could never be saved (fixed)
The dashboard added an "updated_at" field to every save, but the announcements table has no such column, so the
database refused every announcement. (It was like this from the original version; it was never tested properly.)
Now it only sends fields the table has. Tested against the real database: create, edit, publish/unpublish.

After uploading: Dashboard > Announcements > fill the title and text, set Status to "published" > Save item.
It should say "Saved successfully", and the announcement appears on the public site in an
"Updates & announcements" section above the footer.

## 2. Sign-in on a poor connection (improved)
If a sign-in request is dropped or slow, the dashboard now retries automatically (3 tries) and tells you
"The connection is slow. Trying again (2 of 3)…". A wrong password is never retried.
If it still cannot connect, it shows a clear RED message instead of silently reloading.

## If sign-in still fails on a phone or laptop
Open  https://leadership-room-eosin.vercel.app/admin/diagnose.html  on THAT device, type your email and password,
press "Test sign-in", and send the lines it prints. Line 3 shows whether the device can reach Supabase reliably
(3 tries, with timings); line 6 shows Supabase's exact answer to the sign-in.
