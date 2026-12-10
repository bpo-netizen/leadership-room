# Stage 4 — Door check-in (QR scanner) and attendance

## What it does
- **Check-in screen** (dashboard > Check-in), made for a phone at the door:
  1. Choose the **programme** you are checking in (it is remembered).
  2. Tap **Start camera** and point it at a ticket's QR code (on a phone screen, a screenshot or a printout).
  3. A big result appears at the top, with a sound and a vibration:
     - **Green – CHECKED IN**: name, registration number, status.
     - **Amber – ALREADY CHECKED IN**: shows *when* and *by whom* they first checked in.
     - **Red** – ticket not found / not confirmed (payment not completed) / **wrong programme** (says which one the ticket is for) / not allowed / not one of our QR codes.
  4. A live counter shows "Checked in: 37 of 120".
- **No QR code?** Search by name, email or registration number and check the person in by hand. (Emails are partly hidden: a***@gmail.com.) You can also paste a ticket link or code into the same box.
- **Attendance** (Super Admins and Event Managers): per programme: confirmed, checked in, not yet arrived, percentage; search and filter; **check in by hand**; **Undo** a mistake; **Export CSV**.
- **Check-in Staff** see only the Check-in screen (it opens straight away after sign-in), only for programmes they are assigned to (Administrators page).

## Guarantees (all tested)
- **A ticket can be checked in only once.** This is enforced by the database. Twelve phones scanning the same ticket at the same instant produce exactly one check-in and eleven "already checked in".
- A ticket for a different programme than the one selected is **refused**, not checked in.
- Unpaid registrations have no ticket and can never be checked in.
- Staff can only check in people for programmes they are assigned to. Only Event Managers/Super Admins can undo.
- Every scan (checked in / duplicate / refused / undone) is saved in an audit log with who did it.
- If the connection drops, the screen says **"NO CONNECTION – this person was NOT checked in"**. It never shows a false success.
- The camera switches off when you press Stop or leave the screen.

## Deploy — in THIS order
1. **Supabase > SQL Editor:** paste all of `migrations/V14_04_checkin.sql` > Run. (Stages 1–3 SQL must already have been run.)
   Check: `select count(*) from information_schema.tables where table_schema='public' and table_name in ('checkins','checkin_log');` must return `2`.
2. Upload the zip's contents to GitHub (include `package.json` and `package-lock.json`; never `node_modules`). Wait for Vercel **Ready**.
3. No new Vercel settings are needed.

This package also includes the small **email improvement** (the QR is now also attached as a normal image file, with a "can't see the QR code?" line).

## Live checks (cannot be proven from my test environment — please do each once)
1. Create a free test event (published, registration open). Register with your own email. Open the ticket page and keep it on a laptop or a second phone.
2. On your phone: sign in > **Check-in** > pick the test event > **Start camera** (tap *Allow* when the browser asks) > scan the QR on the other screen. Expect **green**.
3. Scan it again after a few seconds. Expect **amber "already checked in"**.
4. **Attendance** page: it shows 1 checked in. Try **Undo**, then scan again.
5. In **Administrators**, add a test *Check-in Staff* assigned only to that event. Sign in with it on a phone: it should open on Check-in and offer only that event.
6. Scan a ticket from a *different* programme: expect a red **WRONG PROGRAMME**.
7. Search by name on the Check-in screen and check someone in by hand.
8. Afterwards, set the test event to draft and remove test staff.

## Tips for the day
- **Needs internet.** There is no offline mode. Before the event, open **Attendance > Export CSV** and keep it as a backup guest list.
- Use a phone with a decent camera, good light, and screen brightness up on the attendee's phone. Printed tickets work too.
- Android Chrome has a built-in fast QR reader. iPhones use a built-in fallback reader (it needs the internet to load the first time).
- Allow the camera for the site when asked. If you tapped *Block* by mistake: browser settings > Site settings > Camera > allow for the site.
- Put the people at the door on Wi-Fi or good mobile data, and have them sign in a few minutes early.

## Undo / rollback
Redeploy the previous deployment in Vercel. The database additions are separate tables and do not affect payments, tickets or emails.
