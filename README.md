# Leadership Room — Version 13 (V12 + Supabase, Paystack and Vercel integration)

This is the existing Leadership Room website. The design, content, images and admin look are unchanged.

**Start here: `SETUP-GUIDE.md`** — one sequential guide covering Supabase, Paystack and Vercel.

What was added:
- `supabase-setup.sql` — ONE database script written for your existing database (add-only).
- `api/` — secure server routes for Paystack (register, verify-payment, paystack-webhook).
- `payment-complete.html` — the page attendees return to after paying.
- Updated `public-content.js` (registration + payment form) and `admin/admin.js` (registrations dashboard).
- `vercel.json`, `package.json`, `.env.example`.
- `tests/` — automated checks (not deployed).

Never put a Paystack secret key or Supabase secret/service-role key in any file. They go only in Vercel Environment Variables.
