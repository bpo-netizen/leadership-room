# Leadership Room V13 — Setup Guide (do the steps in order)

Everything below is done in a web browser. You do not need to edit code except Step 1 (two values).

---------------------------------------------------------------------
## STEP 1 — Supabase public values (ALREADY DONE for you)

`supabase-config.js` already contains your Project URL and publishable key. Nothing to do.

---------------------------------------------------------------------
## STEP 2 — Run the database script (once)

1. Supabase → **SQL Editor → New query**.
2. Open `supabase-setup.sql`, copy EVERYTHING (Ctrl+A, Ctrl+C), paste it, click **Run**.
3. Expected result: "Success. No rows returned." (A "notice" about the Campus Tour event is OK — see Step 6.)
   The script was written from your real tables. It only adds things, and ends with a self-test. If anything is wrong it stops with a message and nothing is saved — send me the exact message.

Your admin login already exists (the `is_admin` check is in your database), so there is nothing more to do here.

---------------------------------------------------------------------
## STEP 3 — Put the project on GitHub, then import to Vercel

1. Create a free account at github.com → **New repository** (Private is fine).
2. Click **uploading an existing file** and drag in the CONTENTS of this project folder (so `index.html`, `api/`, `admin/`, `assets/` are at the top level of the repository — not inside an extra folder). Commit.
3. Go to vercel.com → **Add New → Project** → import that repository.
   - Framework Preset: **Other**. Leave Build Command and Output Directory empty. Click **Deploy**.
4. Note your site address, e.g. `https://leadership-room.vercel.app` (or your own domain once connected).

**Plan note:** Vercel's free *Hobby* plan is limited to non-commercial personal use. A site that collects event payments is likely commercial, so use Vercel **Pro** (or confirm with Vercel) before going live.

---------------------------------------------------------------------
## STEP 4 — Add the 4 secret settings in Vercel

Vercel → your project → **Settings → Environment Variables**. Add each one (tick Production and Preview):

| Name | Value | Where to find it |
|---|---|---|
| `PAYSTACK_SECRET_KEY` | `sk_test_...` for now | Paystack Dashboard → **Settings → API Keys & Webhooks** → Test Secret Key |
| `SUPABASE_URL` | `https://abcd1234.supabase.co` | Supabase → Project Settings → API → Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | `sb_secret_...` | Supabase → Project Settings → API Keys → **Secret key** (the older "service_role" key also works) |
| `SITE_URL` | `https://your-site-address` (no slash at the end) | Your address from Step 3 |

Then: **Deployments → latest deployment → ⋯ → Redeploy**. (Settings only apply to new deployments.)

---------------------------------------------------------------------
## STEP 5 — Tell Paystack where to send payment notifications

Paystack Dashboard → **Settings → API Keys & Webhooks** → set **Test Webhook URL** to:

`https://your-site-address/api/paystack-webhook`

Save. (When you go live you will set the **Live Webhook URL** to the same address.)

---------------------------------------------------------------------
## STEP 6 — Open registration from the admin dashboard

1. Go to `https://your-site-address/admin/` and sign in.
2. Click **Events & Campus Tour**.
3. If you see *Leadership Room Campus Tour 2027 — Ago-Iwoye Edition* in the list, click **Edit** on it. If not, fill the form at the top to create it:
   - Event title: `Leadership Room Campus Tour 2027 — Ago-Iwoye Edition`
   - Theme: `The Weight of Influence`
   - Date: the event date
   - Venue: `Olabisi Onabanjo University, Ago-Iwoye`
   - Description: leave EMPTY (the approved homepage wording stays)
   - Registration method: `built in`
   - Registration ID prefix: `LRCT`
   - Minimum payment: `1500`
4. Tick **Registration open**, set **Status** to `published`, click **Save item**.
5. Open the homepage → Campus Tour section → a **Register & pay** button now appears next to *Express interest*.

---------------------------------------------------------------------
## STEP 7 — Test in Paystack TEST mode (no real money)

1. Click **Register & pay**, fill the form (keep ₦1,500), continue.
2. On Paystack use test card **4084 0840 8408 4081**, any future expiry, CVV **408**.
3. You return to the site and see your registration number (e.g. `LRCT-001`).
4. Check in `/admin/` → **Registrations**: the person shows as **Paid**. Also try a second test with ₦3,000.
5. In Paystack → **Developers → Webhooks / Logs**, the webhook call should show a 200 response. If a payment stays *Pending* in the dashboard, click **Verify** on that row — it asks Paystack directly.

Test registrations use up numbers (LRCT-001, 002…). Tell me before launch if you want the counter reset.

---------------------------------------------------------------------
## STEP 8 — Go live

1. Complete Paystack's business verification so live payments are enabled.
2. Vercel → Environment Variables → change `PAYSTACK_SECRET_KEY` to your **Live** secret key (`sk_live_...`).
3. Paystack → set the **Live Webhook URL** (same address as Step 5).
4. Redeploy in Vercel, then do one real small payment to confirm.

---------------------------------------------------------------------
## What the dashboard can do now
Registrations: see every registration ID, attendee details, amounts, Paid / Pending / Failed; search (name, email, phone, ID, payment reference); filter by status and programme; **Details** per person; **Verify** for unpaid rows; **Export CSV** (exports what is currently filtered).

## Troubleshooting
- "Online registration is not available right now" → one of the 4 Vercel variables is missing or the site wasn't redeployed after adding them.
- No "Register & pay" button → the event isn't both **Status: published** and **Registration open**, or `supabase-config.js` still has placeholders.
- Payment pending after paying → click **Verify** in the dashboard and check the webhook URL in Paystack.
