# Supabase Production Deployment & Integration Guide

This guide outlines the concrete requirements, configuration settings, and step-by-step walkthroughs for deploying the current local Supabase database changes to a production Supabase instance. It covers three main areas:
1. **Database Migrations Deployment**
2. **Custom SMTP Email Provider Integration**
3. **Push Notifications (FCM)** — keys, Edge secrets, production config ship checklist

---

## 1. Database Migrations Deployment

The local Supabase project has database migrations located in `supabase/migrations/`. These define the schema for user profiles, bible interactions, tithes/offerings settings, prayer requests, events, app feedback, pastoral blogs, the **Groups 2.0 / Group Feed** feature, and **push notifications** (`user_device_tokens` + dispatch hooks).

### Prerequisites
- Install the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started) on your local machine:
  ```bash
  brew install supabase/tap/supabase
  ```
- Retrieve your **Production Supabase Project Reference ID** (found in the Supabase Dashboard URL: `https://supabase.com/dashboard/project/<project-ref>`) and your **Database Password**.

### Walkthrough Steps

#### Step 1: Login to Supabase CLI
Authenticate the CLI with your Supabase account:
```bash
supabase login
```

#### Step 2: Link Local Repo to Production Project
From the root of the project directory where the `supabase` folder is located, run:
```bash
supabase link --project-ref <your-production-project-ref>
```
*Note: You will be prompted to enter the database password you set when creating the production Supabase project.*

#### Step 3: Verify Local vs. Production Status
Check if your local migrations are ahead of production:
```bash
supabase db status
```
This lists all migration files and indicates whether they are applied locally and on the remote (production) database.

#### Step 4: Dry-Run / Validate Database Schema
To ensure your production database is currently in sync with the migrations baseline before pushing:
```bash
supabase db diff --use-migra
```
If there are no differences between your local tracking and remote schema, this will return empty.

#### Step 5: Push Migrations to Production
To apply all pending migrations in chronological order to the remote production database, execute:
```bash
supabase db push
```
> [!WARNING]
> Do not manually modify production tables via the Supabase Table Editor prior to running this command, as it can cause schema conflicts or make migrations fail. If you have done so, you may need to resolve the diffs or use `--force`.

#### Step 6: Verify Deployment
Verify that all 17 migrations have been applied:
```bash
supabase db status
```
Verify that all columns, views (like `group_posts_view` and `groups_public_view`), and functions/triggers exist and are working correctly on the Supabase Dashboard.

---

## 2. Custom SMTP Email Provider Integration

By default, Supabase projects use a shared SMTP server which is strictly rate-limited (3 emails per hour). For production, you **must** configure a custom SMTP provider (e.g., **Mailtrap**, **Resend**, **SendGrid**, or **Amazon SES**).

### Production Settings Checklist (Supabase Dashboard)
1. Go to the [Supabase Console](https://supabase.com) -> Select your project -> **Project Settings** -> **Auth**.
2. Scroll to the **SMTP Settings** section.
3. Toggle **Enable Custom SMTP** to **ON**.

| Setting Field | Example (Mailtrap) | Example (Resend) | Description |
| :--- | :--- | :--- | :--- |
| **Sender Email** | `no-reply@yourdomain.com` | `no-reply@lewendewoordpaarl.co.za` | Must be a verified address/domain in your Mailtrap sending console. |
| **Sender Name** | `Lewende Woord Paarl` | `Lewende Woord Paarl` | Display name visible to users in their inbox. |
| **SMTP Host** | `send.smtp.mailtrap.io` | `smtp.resend.com` | The Mailtrap SMTP transactional host. |
| **SMTP Port** | `587` | `587` | Use `587` for STARTTLS (recommended) or `465` for SSL. |
| **SMTP Username** | `api` | `resend` | For Mailtrap, this is literally the string `api`. |
| **SMTP Password** | `[Your Mailtrap SMTP Password]` | `re_prod_xxxxxx` | The SMTP API token generated under your verified domain settings. |

### Mailtrap Integration Walkthrough
1. Log in to your [Mailtrap Console](https://mailtrap.io/).
2. Navigate to **Email Sending** -> **Sending Domains** in the sidebar.
3. Click on your verified domain name.
4. Click the **SMTP/API Settings** tab.
5. Under **SMTP Integration**, choose **Svelte/Flutter** (or generic SMTP) to display credentials:
   - **Host**: `send.smtp.mailtrap.io`
   - **Port**: `587` (or `465` / `2525`)
   - **Username**: `api`
   - **Password**: Copy your generated credentials password.
6. Input these credentials into the Supabase Dashboard SMTP settings as shown above and click **Save**.

### DNS & Deliverability Requirements
To ensure emails do not get flagged as spam:
- **SPF Record**: Add/update a `TXT` record on your domain registrar containing `v=spf1 include:amazonses.com ... ~all` (dependent on your provider).
- **DKIM Records**: Add the CNAME/TXT records provided by Resend/SendGrid to authenticate outgoing emails.
- **DMARC Record**: Add a `TXT` record `_dmarc.yourdomain.com` with `v=DMARC1; p=none;` (or `quarantine` / `reject`).


### Auth URL Configuration
1. Under **Project Settings > Auth**, locate **URL Configuration**.
2. **Site URL**: Change this from `http://127.0.0.1:3000` (local dev) to your production portal URL:
   - e.g., `https://portal.lewendewoordpaarl.co.za`
3. **Redirect URLs**: Update the whitelist of redirect schemes. Ensure these match your production app deep links and portal callbacks:
   - `lwpapp://*` (For Flutter app authentication redirections)
   - `https://portal.lewendewoordpaarl.co.za/auth/callback`
   - `https://portal.lewendewoordpaarl.co.za/auth/reset-password`

---

## 3. Push Notifications (FCM) — Production Ship Checklist

Use this section when promoting the push work from **local** to the **linked remote** Supabase project. Do not run production deploy steps while still iterating only on local.

### 3.1 What was built

| Piece | Location |
|-------|----------|
| Device tokens | `public.user_device_tokens` |
| Blog first-send claim | `pastoral_posts.push_dispatched_at` |
| Dispatch config (URL + shared secret) | `private.push_dispatch_config` |
| Triggers → Edge | `public.invoke_send_push` via `pg_net` |
| Edge Function | `supabase/functions/send-push/` |
| Migrations | `20260809120000_add_push_notifications.sql`, `20260809140000_push_dispatch_config_table.sql` |
| App | FCM token upsert, banners, deep links (LW_App) |

**Events**

| Event | When | Audience |
|-------|------|----------|
| `announcement_sent` | Announcement `pending` → `sent` | All FCM tokens |
| `group_post_created` | New `group_posts` row | Active members **except** author |
| `pastoral_blog_published` | First publish only (`push_dispatched_at` set once) | All FCM tokens (author included) |

**Do not** configure push with `ALTER DATABASE SET app.settings.*` — that requires superuser and fails in Studio. Use `private.push_dispatch_config` only.

### 3.2 Keys and secrets — where they come from

| Name | Where you get it | Used by | Notes |
|------|------------------|---------|--------|
| **Firebase service account JSON** | Firebase Console → Project settings (gear) → **Service accounts** → **Generate new private key** | Edge env `FIREBASE_SERVICE_ACCOUNT_KEY` | Full JSON file contents. **Never commit.** Used only for server-side FCM HTTP v1. |
| **Firebase project ID** | Same JSON field `project_id`, or Firebase Project settings → General | Edge env `FIREBASE_PROJECT_ID` | Must match the project the mobile apps use. |
| **PUSH_WEBHOOK_SECRET** | **You invent it** (`openssl rand -hex 32`) | (1) Edge secret, (2) DB row `private.push_dispatch_config` key `push_webhook_secret` | Same string in both places. Headers: `x-push-secret`. Not from Firebase or Supabase UI. |
| **Supabase service role key** | Hosted: Dashboard → Project Settings → API → `service_role`. Local: `supabase status` | Edge only (`SUPABASE_SERVICE_ROLE_KEY`; auto on hosted when function is deployed) | **Never** put in Flutter app or Portal client. |
| **Supabase project ref** | Dashboard URL `https://supabase.com/dashboard/project/<ref>` | Construct Edge URL below | Used in `edge_function_base_url`. |
| **Edge base URL** | `https://<project-ref>.supabase.co/functions/v1` | DB row `edge_function_base_url` | No trailing path beyond `/functions/v1`. Function path `/send-push` is appended in SQL. |
| **Android package / iOS bundle** | Already fixed: `com.lw.app.lw_app` / `com.lw.app.lwApp` | Firebase client apps + FlutterFire files | Already in repo. |
| **APNs `.p8`** | Apple Developer → Keys | Firebase → Project settings → Cloud Messaging → Apple app | Key ID + Team ID + upload key. Required for **iOS** production push. |
| **Android SHA-1 / SHA-256** | Debug/release keystores (`keytool` / Play App Signing) | Firebase Android app settings | Helps avoid client config issues. |

`anon` key stays in the app for normal API/Auth. It is **not** used by `send-push`.

### 3.3 Production deploy order

Run from the `supabase/` directory with the CLI logged in and linked (`supabase link --project-ref <ref>`).

**Step 1 — Firebase (if not already production-ready)**

1. Confirm Android + iOS apps and FlutterFire config match production package/bundle IDs.
2. Upload APNs `.p8` under Cloud Messaging for the iOS app.
3. Generate service account private key; store outside git.
4. Note `project_id`.

**Step 2 — Create a webhook secret**

```bash
openssl rand -hex 32
# save the output — used twice in the next steps
```

**Step 3 — Set Edge Function secrets on the remote project**

```bash
# Paste the entire service account JSON as the value (single line / escaped as needed)
supabase secrets set FIREBASE_SERVICE_ACCOUNT_KEY='{"type":"service_account",...}'
supabase secrets set FIREBASE_PROJECT_ID='your-firebase-project-id'
supabase secrets set PUSH_WEBHOOK_SECRET='the-hex-from-step-2'
```

Hosted functions already receive `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`; you normally do not set those manually.

**Step 4 — Push migrations**

```bash
supabase db push
```

Applies push tables, triggers, and seeds **local** defaults into `private.push_dispatch_config` (`host.docker.internal...`). Those local URLs are **wrong for production** — fix in the next step.

**Step 5 — Overwrite dispatch config for production**

In **production** SQL Editor (or `psql` as a privileged role):

```sql
insert into private.push_dispatch_config (key, value) values
  (
    'edge_function_base_url',
    'https://YOUR_PROJECT_REF.supabase.co/functions/v1'
  ),
  (
    'push_webhook_secret',
    'SAME_HEX_AS_PUSH_WEBHOOK_SECRET_IN_STEP_3'
  )
on conflict (key) do update set value = excluded.value;
```

Replace:

- `YOUR_PROJECT_REF` with the real ref  
- secret with the **exact** string from Step 2/3  

Verify:

```sql
select key, left(value, 60) as value_preview
from private.push_dispatch_config
order by key;
```

**Step 6 — Deploy the Edge Function**

```bash
# Prefer --no-verify-jwt so the gateway does not require Authorization;
# auth is the shared x-push-secret inside the function (see [functions.send-push] in config.toml).
supabase functions deploy send-push --no-verify-jwt
```

**Step 7 — Smoke production**

1. Production app build points at production Supabase.
2. Sign in on a real device → row in `user_device_tokens`.
3. Portal Send announcement / leader group post / first blog publish.
4. Function logs: Dashboard → Edge Functions → `send-push` → Logs.
5. Optional manual:

```bash
curl -i -X POST 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/send-push' \
  -H 'Content-Type: application/json' \
  -H 'x-push-secret: SAME_HEX_AS_STEP_2' \
  -d '{"event":"announcement_sent","entity_id":"<uuid-of-a-sent-announcement>"}'
```

### 3.4 Payload contract (app deep links)

| `data.type` | Extra data keys | Opens |
|-------------|-----------------|-------|
| `announcement` | `announcement_id` | User announcements list |
| `group_post` | `group_id`, `post_id` | Group feed |
| `pastoral_blog` | `post_id` | Pastoral blog reader |

### 3.5 Local development (recap only)

Already validated path when iterating:

- `supabase start` + migrations applied  
- `supabase functions serve send-push --env-file .env.push.local --no-verify-jwt`  
- `.env.push.local`: `FIREBASE_SERVICE_ACCOUNT_KEY`, `FIREBASE_PROJECT_ID`, `PUSH_WEBHOOK_SECRET`, plus local `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` from `supabase status`  
- Config rows typically:  
  - `edge_function_base_url` = `http://host.docker.internal:54321/functions/v1`  
  - `push_webhook_secret` = same as local env  

Do **not** leave production config pointing at `host.docker.internal`.

### 3.6 Troubleshooting

| Symptom | Check |
|---------|--------|
| `permission denied to set parameter "app.settings..."` | Expected — use `private.push_dispatch_config`, not `ALTER DATABASE`. |
| Triggers no-op, no HTTP | Config keys missing/empty; see warnings on `invoke_send_push`. |
| `401` from function | `push_webhook_secret` ≠ Edge `PUSH_WEBHOOK_SECRET`. |
| `sent: 0`, `no_tokens` | User never registered FCM (permission / not logged in). |
| FCM auth errors | Service account JSON malformed, wrong project id, or key not enabled for FCM. |
| Group author gets no push | By design. |
| Blog republish no push | By design (`push_dispatched_at` already set). |
| iOS only broken | APNs key not uploaded / wrong Team/Key ID / no physical device. |

### 3.7 Security

- Service account JSON + `PUSH_WEBHOOK_SECRET` + `service_role` never in app repositories or client env files committed to git.
- `private.push_dispatch_config` is not granted to `anon` / `authenticated`.
- Invalid FCM tokens cleaned by the Edge Function on error.
