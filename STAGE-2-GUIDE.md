# Stage 2 — Configurable registration forms, fees, capacity, free & complimentary

## What you can now do from the dashboard (no code)
- **Per event/edition:** choose how people pay — *minimum* (as before), *fixed price*, or *free*.
- **Capacity** (blank = unlimited) and a **closing date/time** (blank = none).
- **Form builder:** show/hide/require Phone, Institution, Department, "hoping to gain"; add up to 12 of your own questions (short answer, long answer, dropdown, tick box). Name and email are always asked.
- **Registrations page:** new statuses (Free, Complimentary), answers to your questions in Details and in the CSV.
- **Complimentary registration** (Super Admin): for speakers/sponsors/guests. Needs a written reason; gets a normal ID; recorded in the audit log.
- Event Managers can edit forms, capacity and deadlines, but **not prices or ID prefixes**.
- Existing items behave exactly as before (minimum amount, same form).

## Deploy — in THIS order
1. Supabase > SQL Editor: paste all of `migrations/V14_02_forms_and_fees.sql` > Run. (Needs Stage 1 SQL already run.)
2. Commit/upload the files; Vercel redeploys.
3. Do NOT deploy before step 1 — the new registration code needs the new columns.

## Live checks (cannot be proven from my test environment)
1. Events page > edit Campus Tour: you should see "How attendees pay", capacity, closing date and "Registration form". Save without changes; it should say Saved.
2. Create a test event: free, published, registration open, built-in. On the homepage register for it; you should get a registration number with no payment.
3. Make another test event with a fixed price; confirm Paystack shows exactly that amount.
4. Registrations page: see the Free row; try "Add complimentary registration".
5. Delete the test events afterwards.

## Things to know
- A seat is held for **30 minutes** while someone is paying. Abandoned attempts release it.
- If someone pays after the programme filled up (e.g. after 30 min), the payment is still recorded as paid — you'd see the programme slightly over capacity. Their money is never ignored.
- Free registrations show a registration number on screen. **No email yet** (needs a sending domain; see below).
- Old function `start_registration` is kept (unused) so a code rollback stays safe.

## Undo
Redeploy the previous deployment in Vercel. The database changes are additive and the old code still works with them (tested for registration; the old dashboard was not re-tested against the new schema).

## Known test flakiness
`tests/e2e.js` sometimes times out waiting for the Paystack redirect. It does this on your original V13 code too (1 of 8 runs), at the same step. Re-run it if it happens.
