# Kairo Google account setup

Kairo uses Supabase Auth with Google OAuth, PKCE, a desktop deep link, and Row Level Security. Never place a Supabase `service_role` key in this app.

## 1. Create the database

1. Create a Supabase project.
2. Open the SQL Editor.
3. Run [`supabase/schema.sql`](supabase/schema.sql).

The policies make `auth.uid()` match `user_id`, so authenticated users can only read and write their own Kairo state.

Run the full schema again whenever this file changes. It also installs the
`delete_user()` RPC used by **Delete Account**. The function is
`security definer`, checks `auth.uid()`, and lets a signed-in user delete only
their own Kairo account. Deleting a Kairo account does not delete the person's
Google account.

## 2. Configure Google

1. In Google Auth Platform, create a Web OAuth client.
2. Add the Supabase callback shown in the Supabase Google provider page as an authorized redirect URI. It normally looks like:

   `https://YOUR_PROJECT_REF.supabase.co/auth/v1/callback`

3. Put the Google Client ID and Client Secret in Supabase Dashboard → Authentication → Providers → Google.

## 3. Allow Kairo's desktop callback

In Supabase Dashboard → Authentication → URL Configuration, add this redirect URL:

`kairo://auth-callback`

The Windows installer registers the `kairo://` protocol and returns the one-time PKCE authorization code to the app.

## 4. Allow a deployed web/PWA callback

For every web origin where Kairo is deployed, add its full callback location in
Supabase Dashboard → Authentication → URL Configuration → Redirect URLs.
Keep the deployment subpath if there is one, for example:

`https://example.com/kairo/`

Do not use the desktop `kairo://auth-callback` URL for the web build. Kairo's
web bridge derives the redirect URL from the directory containing the current
page, so it works both at an origin root and under a static-host subpath.

## 5. Add the public app configuration

Edit [`auth-config.json`](auth-config.json):

```json
{
  "supabaseUrl": "https://YOUR_PROJECT_REF.supabase.co",
  "supabasePublishableKey": "YOUR_SUPABASE_PUBLISHABLE_KEY",
  "redirectUrl": "kairo://auth-callback"
}
```

The publishable key is designed for client apps. Data isolation comes from RLS. Do not use the `service_role` secret.

For a packaged Portable build, an `auth-config.json` placed next to `Kairo.exe` overrides the bundled blank config. This lets you configure a build without changing application code.

Environment variables can override the file during development:

- `KAIRO_SUPABASE_URL`
- `KAIRO_SUPABASE_PUBLISHABLE_KEY`

The PWA uses [`public/web-config.json`](public/web-config.json) instead. It may
contain the same Supabase URL and publishable key because publishable keys are
designed to be shipped to clients and access remains protected by RLS. Never
place the `service_role` key or the Google OAuth client secret in this file.

If the web config is missing, invalid, or offline, Kairo deliberately opens in
local guest mode rather than blocking the app.

## 6. Test

1. Run `npm start` or install a fresh Windows build.
2. Complete onboarding.
3. Select **Continue with Google**.
4. Confirm the browser returns to Kairo.
5. Sign out and sign back in; the same habits and goals should be restored.
6. With a disposable test account, use **Delete Account**, type `DELETE`, and
   confirm that both `Authentication > Users` and the matching `user_states`
   row are removed. Signing in again with the same Google address should create
   a fresh Kairo account.
7. Serve `public/` over HTTP(S), open the web/PWA build, and confirm that Google
   returns to the exact deployed directory.
8. Verify guest → empty account imports automatically, while guest → account
   with cloud data shows the device/cloud choice and creates recovery snapshots.
9. Turn the network off, make several changes, then reconnect and confirm only
   the latest state is uploaded and the sync status returns to backed up.

Official references:

- https://supabase.com/docs/guides/auth/social-login/auth-google
- https://supabase.com/docs/guides/auth/redirect-urls
- https://supabase.com/docs/guides/database/postgres/row-level-security
