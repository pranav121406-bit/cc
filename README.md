# Criesma Cristal

Rotaract Christmas Secret Buddy & Dares platform built with React, Vite, Tailwind CSS, and Supabase (PostgreSQL + Auth).

## Environment Variables

Copy `.env.example` to `.env` and configure:

- `VITE_SUPABASE_URL` — Your Supabase project HTTPS URL (`https://<project-ref>.supabase.co`)
- `VITE_SUPABASE_ANON_KEY` — Your Supabase project public `anon` key

Never expose `service_role` keys or database passwords in frontend code or `.env` files committed to Git.

## Database Migration Order

Run the SQL migrations in order in the Supabase SQL Editor (do **not** reset or drop existing production tables):

1. `supabase/migrations/001_schema.sql` — Base tables, triggers, RLS policies, and RPCs
2. `supabase/migrations/002_grants.sql` — PostgREST schema, table, and sequence grants
3. `supabase/migrations/003_security_and_hardening.sql` — Scalability indexes, `NOT VALID` integrity constraints, tightened RLS/column grants, advisory/row locks, deadline enforcement, and `moderation_dares` RPC
4. `supabase/migrations/004_photo_storage.sql` — Private `dare-proofs` storage bucket, `dare_proofs` metadata table, storage RLS policies, per-participant photo quotas, `register_dare_proof` / `storage_usage_summary` / cleanup RPCs, and photo-enabled `respond_dare` / `moderation_dares`

Deploy the trusted image validation Edge Function after applying `004_photo_storage.sql`:

```bash
supabase functions deploy upload-dare-proof --project-ref <project-ref>
```

Promote your initial super admin via the Supabase SQL Editor after signing up:

```sql
update public.profiles
set role = 'super_admin', status = 'approved'
where email = 'you@example.com';
```

## Supabase Auth & Email Configuration

In the Supabase Dashboard under **Authentication**:

1. **Email Provider:** Enable email confirmation.
2. **URL Configuration:**
   - **Site URL:** `https://<your-vercel-domain>`
   - **Redirect URLs:**
     - `https://<your-vercel-domain>/login`
     - `https://<your-vercel-domain>/reset-password`
     - `http://localhost:5173/**` (for local development)
3. **Custom SMTP & Rate Limits (Brevo):** Configure Brevo SMTP in Supabase Auth and disable Brevo click/link tracking so verification and password-reset URLs are not rewritten. Brevo's Free tier allows **300 emails/day** (registrations + resends + password resets combined), so stagger 600–700 participant registrations across 3–4 days (e.g., by club batches of ~150–200/day). Never disable email confirmation to bypass rate limits.

## Storage Capacity & Post-Event Cleanup

- **Limits:** Supabase Free includes **1 GB** storage and **5 GB** egress/month.
- **Guardrails:** Client compresses & strips EXIF metadata to **~300 KB** (WebP/JPEG, max 1280px). The Edge Function + `004_photo_storage.sql` enforce a **512 KB** hard max size, magic-byte + dimension validation, **1 active photo per dare**, and **5 active photos per participant** (worst-case 700 × 5 × 250 KB ≈ 875 MB).
- **Orphan & Post-Event Cleanup:**
  1. Export participant CSV from **Admin → Participants** and archive approved proof photos if needed.
  2. Query `select * from public.list_cleanup_proofs(24);` to list replaced objects, delete those paths from the `dare-proofs` bucket in Supabase Storage, and mark them deleted via `select public.mark_proofs_deleted(ARRAY[...]::uuid[]);`.
  3. After `photo_retention_days` (default 30 days), remove remaining objects from `dare-proofs` in Supabase Storage.

## Local Development & Verification

```bash
npm install
npm run dev      # Start Vite dev server
npm run lint     # Run ESLint
npm test         # Run Vitest frontend tests
npm run build    # Production build to dist/
```

Database security, upgrade-path, concurrency, and HTTP PostgREST integration tests (`tests/db-security-and-scale.mjs`, `tests/supabase-http-integration.mjs`) are guarded to run **only** against empty local/ephemeral PostgreSQL databases and refuse cloud/production hosts.

## Vercel Deployment

`vercel.json` is preconfigured for Vite SPA routing and security headers (`Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, `Strict-Transport-Security`).

1. Import the repository in Vercel (`Framework Preset: Vite`, `Build Command: npm run build`, `Output Directory: dist`).
2. Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in Vercel Environment Variables.
3. Deploy. Direct navigation and refreshes on `/login`, `/register`, `/reset-password`, `/dashboard/*`, and `/admin/*` are handled via `vercel.json` rewrites. (`netlify.toml` is also retained for Netlify compatibility.)

## Rollback Procedure

- **Frontend (Vercel):** In Vercel → **Deployments**, select the previous working deployment and click **Promote to Production**.
- **Database (Supabase):** Restore from the pre-migration snapshot/PITR backup taken before applying `003_security_and_hardening.sql` or `004_photo_storage.sql`.
