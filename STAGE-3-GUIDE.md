# Stage 3 — Tickets (QR codes) and confirmation emails

## What attendees get
- **A ticket page** for every confirmed registration (paid, free or complimentary): registration ID, programme, date, venue and a **QR code**, with "Save QR image" and "Print / save as PDF".
- The ticket link is long and random (unguessable). It is shown on the "payment confirmed" page, on the free-registration confirmation, and in the email.
- **An email** with the ticket and QR code, sent once per confirmation (paid, free or complimentary).
- **"Find my ticket"** (`/ticket.html`): they enter their email + registration number and the ticket is emailed to the address on file. It never reveals whether a registration exists.

## What you can do in the dashboard
- **Registrations page:** each confirmed row shows the email state (emailed / failed / not set up). *Details* shows the ticket link and the full problem if an email failed. **Resend ticket** per row.
- **Send a test email** (Super Admin): proves your Gmail setup works before real attendees depend on it.
- Complimentary registrations email the guest's ticket immediately.
- Deleting an event that has registrations now explains why, in plain words, and what to do instead.

## Important: email can never break a payment
If Gmail is not set up or is down, payments and registrations still complete. The row simply shows "Email not set up" or "Email failed", and you press **Resend ticket** later.

## Deploy — in THIS order
1. **Supabase > SQL Editor:** paste all of `migrations/V14_03_tickets.sql` > Run. (Stages 1 and 2 SQL must already have been run.) Check: `select count(*) from public.registrations where payment_status in ('paid','free','complimentary') and ticket_code is null;` must return `0`.
2. **Upload the files to GitHub** (everything in the zip). The zip contains `package.json` and `package-lock.json`: they tell Vercel to install the two new libraries (`nodemailer`, `qrcode`) automatically. **Never upload a `node_modules` folder.**
3. Wait for Vercel to show **Ready**. Tickets and QR codes now work. Email works after the next section.

## Set up Gmail sending (about 5 minutes)
Use the Gmail account that will send the tickets (the "From" address will be that Gmail address; replies go to `elevatesummit001@gmail.com`).
1. Sign in to that Google account > **Security** > turn on **2-Step Verification** (required by Google).
2. Open **https://myaccount.google.com/apppasswords**, create an App Password named "Leadership Room". Google shows 16 letters (in groups of 4). Copy them. (It is NOT your normal password.)
3. Vercel > your project > **Settings > Environment Variables** > add (for Production):
   - `GMAIL_USER` = the Gmail address
   - `GMAIL_APP_PASSWORD` = the 16 letters (spaces are fine)
   - optional `EMAIL_REPLY_TO` = where replies should go (default: elevatesummit001@gmail.com)
4. **Redeploy** (Deployments > the latest > ⋯ > Redeploy). Environment variables only apply to new deployments.
5. Dashboard > Registrations > **Send a test email**. If it fails, the message says exactly why.

## Live checks (cannot be proven from my test environment)
1. **Send a test email** (above) arrives, with a QR code, and replying goes to the team address.
2. Register for a **free** test programme with an email you own: you should get the confirmation screen with **View my ticket**, then the email.
3. Open the ticket on your phone; scan the QR code with a second phone: it should open the same ticket.
4. **Find my ticket:** `/ticket.html`, enter that email and registration number; a second email arrives. (Asking again within 5 minutes is deliberately ignored.)
5. Registrations page: that row says *Ticket emailed*; try **Resend ticket**.
6. Optional: one real small payment on the Campus Tour (or a test-mode Paystack key) and confirm the ticket email arrives after payment.
7. Remove test registrations/events afterwards (events with registrations: set to draft, or use the SQL from earlier).

## Limits to know
- **Gmail allows about 500 emails per day** from one account. Fine for normal use; very large events should be spread out.
- Emails from a personal Gmail can land in **spam** at first. That is why the ticket link and "Find my ticket" exist, and why the confirmation page always shows the ticket directly.
- If you later get a domain, we can switch to a proper sender (Resend) without redoing anything else.
- A paid attendee's email is sent when payment is verified, so it can take a few seconds after they pay.
- If sending ever takes longer than ~6.5 seconds it is cut off and marked *failed*; press **Resend ticket**.

## Undo
Redeploy the previous deployment in Vercel. The database changes are additive; old code ignores the new columns.
Nothing here changes payment behaviour.

## Coming next (Stage 4)
Door check-in: a scanner page that reads these QR codes, shows who the person is, marks them checked in and refuses a second scan.
