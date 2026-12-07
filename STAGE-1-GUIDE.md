# Stage 1 — Administrator roles and scopes

## What changes
- **Roles:** Super Admin (everything), Event Manager (edit/publish assigned items, see their registrations), Check-in Staff (see assigned items; scanner comes in Stage 4).
- **Scopes:** an Event Manager or Check-in Staff member is limited to specific editions/events, or to "all".
- **Administrators page** in the dashboard (Super Admins only): add, edit, reset password, remove. **My account** page: change your own password.
- Rules are enforced **in the database**, not just hidden in the screen.
- Existing admin(s) automatically become Super Admin. Nothing is deleted.

## Deploy — in THIS order
1. **Supabase > SQL Editor:** paste all of `migrations/V14_01_roles_and_scopes.sql` and Run. (The old dashboard keeps working after this step.)
2. **Check:** in the SQL editor run `select user_id, email, role from public.admin_users;` — you should see yourself as `super_admin`.
3. **Commit and push** the changed files; Vercel redeploys.
4. **Vercel env vars:** no new ones are needed for this stage. `SUPABASE_SERVICE_ROLE_KEY` (already set) is used by the new `/api/admin-users` route.
5. Sign in to `/admin/` → you should see **Administrators** and **My account**.

## Live checks (these cannot be proven from my test environment — please confirm each once)
1. **Add an administrator** with a test email, role Check-in Staff. A temporary password appears. If you see "Something went wrong", open Vercel > Logs; the line starting `admin-users error:` says why. (This is the first live use of Supabase's Auth admin API with your secret key.)
2. **Sign in as that person** in a private window: they should see only Overview and My account.
3. **Event Manager test:** add a second test admin as Event Manager limited to one event; confirm they can edit only that event and cannot see Settings or Administrators.
4. Remove the test admins afterwards.

## Undo
Paste `migrations/V14_01_ROLLBACK.sql` in the SQL editor. It restores the original policies exactly and deletes no data.

## Known limits (deliberate, tracked for later stages)
- **Media uploads:** the media bucket's own storage policies were not part of the export, so any administrator who can reach the upload API may still upload. The Media page is hidden for non-Super roles, but the bucket rules are unchanged until I see them. Run: `select policyname, cmd, roles, qual, with_check from pg_policies where schemaname='storage' and tablename='objects';`
- **Temporary passwords** are shown once to the Super Admin to pass on privately. Emailed invitations arrive with the Resend work (Stage 3).
- **Check-in staff** see assigned events only. The scanner and its attendee lookup arrive in Stage 4.
- The admin page still loads `supabase-js@2` unpinned from a CDN (unchanged from before).

## Tests
`npm test` (API) · `npm run test:db` (real PostgreSQL; needs a local Postgres) · `NODE_PATH=... npm run test:ui` (real browser, needs Playwright).
