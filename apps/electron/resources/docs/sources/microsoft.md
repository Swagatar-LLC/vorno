# Microsoft services — shared setup

Read this before Outlook, Microsoft Calendar, Teams, or SharePoint. One Entra app
registration covers all four.

## Check this first — the source needs its own app, and sign-in is unavailable

**The source names its own Entra app registration in `config.json`.** Set
`api.microsoftOAuthClientId` to the app's Application (client) ID. For an app that
accepts accounts from a single organization, also set `api.microsoftTenantId` (the
directory ID or a domain such as `contoso.onmicrosoft.com`); otherwise leave it out
and the sign-in uses `common`.

A build can carry a built-in app instead, but only if `MICROSOFT_OAUTH_CLIENT_ID` was
set when it was built. Vorno's release workflow does not set it, so in a released
build `source_microsoft_oauth_trigger` without `microsoftOAuthClientId` fails with
"Microsoft OAuth not configured. Set microsoftOAuthClientId in the source's api
config (your own app registration), or build with the MICROSOFT_OAUTH_CLIENT_ID
environment variable." Setting the variable when launching a released build does not
help.

Changing `microsoftOAuthClientId` (adding, changing, or removing it) signs the source
out; trigger the sign-in again.

**In-app sign-in currently depends on a relay that is not working.** The app sends
the provider the redirect URI `https://agents.craft.do/auth/callback`, an
upstream-hosted relay Vorno does not operate, and carries its own local callback in
the request state. On 2026-12-03 that address answered with a redirect to
`www.craft.do` instead of relaying. So expect the browser sign-in not to return to
Vorno until Vorno runs its own relay (ADR-0025). This has not been tested with a real
Microsoft sign-in.

So the honest sequence is:

1. Tell the user this up front, before building anything.
2. If they want a Microsoft task done *now*, use the in-app browser. Microsoft is the
   single most common case where browser-first is the right call.
3. If they still want a source, have them register the Entra app (below), put its
   client ID (and tenant, if single-tenant) in `config.json`, then authenticate.

## Registering the Entra app

1. <https://portal.azure.com/> → **Microsoft Entra ID** → **App registrations** →
   **New registration**.
2. Name it (e.g. "Vorno"). Choose the supported account types the user needs —
   single-tenant if this is one organization, or the multitenant/personal option if
   they use a personal Microsoft account.
3. Leave **Redirect URI empty at registration**. Microsoft's own guidance is to add
   it afterward on the Authentication blade.
4. **Manage → Authentication → Add a platform → Mobile and desktop applications.**
   Add the two redirect URIs Vorno's code uses: `https://agents.craft.do/auth/callback`
   (the relay the in-app sign-in sends; see above) and

   ```
   http://localhost/callback
   ```

   (the local callback the self-contained sign-in path uses).

   **The port is deliberately omitted, and that is correct.** Per RFC 8252, Entra
   ignores the port when matching a `localhost` redirect URI — `http://localhost/callback`
   matches `http://localhost:53219/callback` and every other port. Vorno's callback
   server picks an ephemeral port, so a registered URI with a fixed port would fail
   on most launches with `AADSTS50011`. This applies to the `localhost` URI only.

   Two rules that bite here:
   - **Do not register several localhost URIs differing only by port.** Entra picks
     one arbitrarily and applies its platform type to all of them.
   - **The path is case-sensitive and *is* matched.** It must be `/callback`.

5. **Manage → API permissions → Add a permission → Microsoft Graph → Delegated
   permissions.** Add the ones the service guide names. Delegated means the app
   acts as the signed-in user and can reach only what that user can reach — this is
   what you want. Application permissions are tenant-wide and need admin consent.
6. **Overview → Application (client) ID** — this is the value for
   `microsoftOAuthClientId`. For a single-tenant app, **Overview → Directory (tenant)
   ID** is the value for `microsoftTenantId`.

**No client secret is needed.** A public client/native registration uses PKCE.

## config.json shape

```json
{
  "type": "api",
  "provider": "microsoft",
  "api": {
    "baseUrl": "https://graph.microsoft.com/v1.0/",
    "authType": "oauth",
    "microsoftService": "outlook",
    "microsoftOAuthClientId": "00000000-0000-0000-0000-000000000000",
    "testEndpoint": { "method": "GET", "path": "me" }
  }
}
```

`https://graph.microsoft.com/v1.0/me` is a good `testEndpoint` for every Microsoft
service — it is covered by `User.Read`, which every scope set includes.

## Scopes

Vorno's built-in `microsoftService` sets are **read/write by default**:

| `microsoftService` | Scopes |
|---|---|
| `outlook` | `Mail.ReadWrite`, `Mail.Send`, `User.Read`, `offline_access` |
| `microsoft-calendar` | `Calendars.ReadWrite`, `User.Read`, `offline_access` |
| `onedrive` | `Files.ReadWrite`, `User.Read`, `offline_access` |
| `teams` | `Chat.ReadWrite`, `ChannelMessage.Send`, `User.Read`, `offline_access` |
| `sharepoint` | `Sites.ReadWrite.All`, `User.Read`, `offline_access` |

Override with a custom `microsoftScopes` array in `api` when the user asked for
read-only; it takes precedence over `microsoftService`, and the service guides list
the read-only equivalents. `User.Read` and `offline_access` are
force-added to any custom set, so you do not need to include them (and including
them is harmless).

Drop `offline_access` only if you *want* the connection to die when the access token
expires — it is what enables refresh.

## Gotchas

- Admin consent: `Sites.ReadWrite.All` and several other Graph permissions require a
  tenant administrator to consent. In a managed organization the user often cannot
  self-approve. Check before promising it will work.
- The scopes are requested as full URIs (`https://graph.microsoft.com/Mail.Read`),
  not bare names, in Vorno's config.
- Without `microsoftTenantId`, Vorno authenticates against the `common` endpoint,
  which accepts both work or school accounts and personal Microsoft accounts. A
  single-tenant registration needs `microsoftTenantId`: Entra refuses `common` for
  it (`AADSTS50194`), and a personal account is rejected.
- `AADSTS50011` always means redirect-URI mismatch. Check the path and the platform
  type before anything else.

---

_Verified 2026-08-17 against Microsoft Learn's "Redirect URI (reply URL) best practices
and limitations" (the source of the localhost port-matching rule). Config fields,
redirect URIs and the release-build behavior re-checked 2026-12-03 against Vorno's
source (`packages/shared/src/auth/microsoft-oauth.ts`,
`packages/shared/src/sources/credential-manager.ts`, `packages/core/src/branding.ts`,
`.github/workflows/release.yml`); not against a live sign-in._
