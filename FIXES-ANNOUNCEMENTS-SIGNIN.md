# Fixes: announcements, and the silent sign-in

## Upload these (keep the folder structure)
- `vendor/`  (NEW folder with 2 files: the sign-in library and the QR reader, now hosted on YOUR site)
- `index.html`, `vercel.json`
- `admin/admin.js`, `admin/index.html`, `admin/diagnose.html`
No database (SQL) change. Files in `tests/` are optional.

## 1. Announcements could never save (fixed)
The dashboard sent an `updated_at` field that the announcements table does not have. Fixed and tested
against the real table. After uploading: Announcements > title + text > Status "published" > Save.
It appears on the public site above the footer.

## 2. Sign-in that succeeds and then goes silent (fixed at the root)
The site (public pages AND dashboard) downloaded its sign-in library live from a third-party CDN at a
floating version, with no visible failure. It is now hosted on your own site at a fixed, tested version.
Every step after sign-in now shows what it is doing ("Checking permissions…", "Loading your role…"). If a step stalls, a red
message names the step. If the library or the dashboard script cannot start, a red message says so.
The page can no longer reload silently. A dropped connection is retried automatically (3 tries).

## If it still fails
Read the RED message under the Sign in button and send it to me exactly. It now says where it stopped.
The page /admin/diagnose.html still works as a second check. Delete it when finished.
