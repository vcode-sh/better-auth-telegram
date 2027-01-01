# OIDC: Log In With Telegram

OIDC (OpenID Connect) is the standard "Sign in with..." flow that Google, Apple and others use. Telegram calls its version **Log In With Telegram**. Your user clicks a button, goes to Telegram's login page at `oauth.telegram.org`, confirms in the Telegram app, and comes back to your site signed in.

Choose OIDC when your app is a website and you want a standard OAuth 2.0 flow, or the user's phone number. For a quick button on a website, the [Login Widget](./usage.md) needs less setup; inside Telegram, use a [Mini App](./miniapps.md).

## Contents

- [How it works](#how-it-works)
- [Setup](#setup)
- [Add the sign-in button](#add-the-sign-in-button)
- [What gets stored](#what-gets-stored)
- [Use one user across sign-in methods](#use-one-user-across-sign-in-methods)
- [Phone numbers](#phone-numbers)
- [Link Telegram OIDC to a signed-in user](#link-telegram-oidc-to-a-signed-in-user)
- [Only allow existing users](#only-allow-existing-users)
- [Sign in with an ID token you already have](#sign-in-with-an-id-token-you-already-have)
- [Things to know about Telegram's OIDC](#things-to-know-about-telegrams-oidc)
- [Known limitations](#known-limitations)

## How it works

1. The user clicks your button. Your client calls Better Auth's `/sign-in/social` with the provider `telegram-oidc`.
2. The browser goes to `oauth.telegram.org`. The user picks their Telegram account and confirms the sign-in in the Telegram app.
3. Telegram sends the browser back to `https://<your domain>/api/auth/callback/telegram-oidc` with a one-time code.
4. Your server exchanges the code for an **ID token**, a signed message describing the user. The plugin checks the signature, the issuer, the audience, the expiry and a one-time value called the nonce, and only then reads the user's details.
5. Better Auth finds or creates the user, starts a session and sends the browser to your `callbackURL`.

The plugin adds a provider called `telegram-oidc` to Better Auth's built-in social sign-in. It doesn't add OIDC endpoints of its own; PKCE, the `state` check and the callback are Better Auth's standard machinery.

## Setup

### 1. Configure the bot in BotFather

Follow [Telegram bot setup: OIDC](./telegram-bot-setup.md#oidc). In short: switch the bot to OpenID Connect, register `https://<your domain>/api/auth/callback/telegram-oidc` as a redirect URI, and copy the **Client ID** and **Client Secret**.

> **Remember the two-bot rule.** Switching a bot to OpenID Connect permanently turns off its legacy Login Widget. If you also use the Login Widget, OIDC needs its own bot.

### 2. Configure the server

**OIDC only:**

```ts
// auth.ts
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { telegram } from "better-auth-telegram";

export const auth = betterAuth({
  database: new DatabaseSync("./sqlite.db"),
  plugins: [
    telegram({
      loginWidget: false,
      oidc: {
        enabled: true,
        clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
        clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
      },
    }),
  ],
});
```

**OIDC together with the Login Widget** (two bots):

```ts
// auth.ts
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { telegram } from "better-auth-telegram";

export const auth = betterAuth({
  database: new DatabaseSync("./sqlite.db"),
  plugins: [
    telegram({
      // Bot A: Login Widget (and Mini App, if you enable it)
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      botUsername: process.env.TELEGRAM_BOT_USERNAME,
      // Bot B: switched to OpenID Connect in BotFather
      oidc: {
        enabled: true,
        clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
        clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
      },
    }),
  ],
});
```

`clientSecret` is **required**, and it is the Client Secret from BotFather, **not** the bot token. Without it, the plugin warns at startup and every OIDC sign-in fails with 500 `OIDC_CLIENT_SECRET_REQUIRED`. If you leave out `clientId`, the plugin uses the bot ID from `botToken`.

All OIDC options are in [Configuration: OIDC](./configuration.md#oidc-options).

### 3. Update the database

Run `npx auth@1.7.32 migrate` (or `generate` for Prisma and Drizzle), then `npx auth@1.7.32 check schema`, as in [Installation](./installation.md#3-update-your-database). An OIDC-only setup adds no columns of its own, but Better Auth's own tables must exist.

## Add the sign-in button

```ts
// telegram-oidc-button.ts
import { authClient } from "./auth-client";

export async function signInWithTelegram() {
  const { error } = await authClient.signInWithTelegramOIDC({
    callbackURL: "/dashboard", // where to go after signing in
    errorCallbackURL: "/login", // where to go if sign-in fails
  });
  if (error) {
    console.error("Could not start Telegram sign-in:", error.message);
  }
}
```

Call it from a click handler, for example `<button onClick={signInWithTelegram}>Sign in with Telegram</button>` in React. The browser leaves your page; there is no widget script and nothing to clean up.

If something fails after Telegram, Better Auth sends the browser to `errorCallbackURL` (or its own error page) with `?error=<code>` in the URL. The codes are explained in [Troubleshooting: OIDC](./troubleshooting.md#oidc).

`signInWithTelegramOIDC` is a shortcut for Better Auth's `signIn.social`. Use `signIn.social` directly when you need its other options, such as a separate page for new users:

```ts
import { authClient } from "./auth-client";

export async function signInWithTelegramWelcome() {
  await authClient.signIn.social({
    provider: "telegram-oidc",
    callbackURL: "/dashboard",
    newUserCallbackURL: "/welcome",
  });
}
```

## What gets stored

A new OIDC user gets:

- **name**: the `name` claim, or given name + family name, or the username.
- **image**: the `picture` claim (Telegram profile photo URL).
- **email**: an unverified placeholder, normally `<sub>@telegram-oidc.placeholder.invalid` for short email-safe subjects; opaque or long subjects use a bounded derived label ([why](./installation.md#placeholder-emails)).
- an **account** with provider ID `telegram-oidc` and account ID `sub`.

When the Login Widget, Mini App or `botUsers` is also enabled, the Telegram columns exist and the plugin copies more details from the verified ID token after each OIDC sign-up, sign-in and link. When that changes the signed-in user, the plugin issues the new session cookie again with the stored user, so the session (including `session.cookieCache` and stateless mode) carries the new values right away. Framework cookie plugins such as `nextCookies()` must come last in `plugins`, as Better Auth requires, so they forward that cookie:

| ID token claim | Copied to |
|---|---|
| `id` (the Telegram user ID) | `user.telegramId` and `account.telegramId` |
| `preferred_username` | `user.telegramUsername` and `account.telegramUsername` (cleared when the user removes their Telegram username) |
| `phone_number` (with `requestPhone`) | `user.telegramPhoneNumber` |

This lets someone who signed up with OIDC later sign in with the Login Widget or a Mini App and keep the same user account. Since 3.2.0, OIDC also finds users who started with either of those methods. See [Use one user across sign-in methods](#use-one-user-across-sign-in-methods) for the conditions.

Safety rules: the details only go to the user who owns the `telegram-oidc` account for that token's `sub`. The plugin never overwrites a different `telegramId` already on the user, and never copies a Telegram ID that another user already has (it logs a warning instead).

A hook that refuses an identity update stops sign-in with `IDENTITY_UPDATE_REJECTED`, before a new session is created. Identity-field writes use one transaction when your adapter supports it. Better Auth may already have created the base user and OIDC account before this step; fix the rejecting hook and retry instead of deleting user data.

In OIDC-only mode there are no Telegram columns, so nothing is copied.

**Changing the stored values.** `mapOIDCProfileToUser` receives the verified claims and can change `name`, `image` and `email` for new users:

```ts
import { telegram } from "better-auth-telegram";

export const telegramPlugin = telegram({
  loginWidget: false,
  oidc: {
    enabled: true,
    clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
    clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
    mapOIDCProfileToUser: (claims) => ({
      name: claims.preferred_username ?? claims.name,
    }),
  },
});
```

The mapper runs on every sign-in attempt; its profile values are stored for new users. To keep returning users up to date as well, set `updateUserInfoOnSignIn: true`: once Better Auth has allowed a sign-in (your `validateUserInfo` included), the plugin writes `name`, `image` and the mapper's other fields onto the user. It never changes the email or `emailVerified`. Better Auth's own `overrideUserInfoOnSignIn` would write the placeholder email back over a real one, so the plugin doesn't support it and warns at startup if it is set. It also applies when the first OIDC sign-in links an existing user, whether by the verified Telegram identity or by Better Auth's email-linking rules. If the update fails (a hook refuses it, or a field's validator rejects a mapped value), the plugin logs a warning and the user signs in with the stored profile. The result is merged over the defaults above. Both `id` and `emailVerified` are ignored, and a mapper email stays unverified: Telegram verifies no email address. Returning `telegramId` or `telegramPhoneNumber` does nothing (Better Auth drops those fields because users may not set them); the plugin fills them itself.

The mapper may be async, as with Better Auth's `mapProfileToUser`, so it can look the user up in your own data. Throwing an `APIError` refuses the sign-in: no user, account or session is created. As with Better Auth's built-in providers, the callback then answers with that error's status (here 403) instead of redirecting to `errorCallbackURL`.

```ts
import { APIError } from "better-auth/api";
import { telegram } from "better-auth-telegram";

export const membersOnly = telegram({
  loginWidget: false,
  oidc: {
    enabled: true,
    clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
    clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
    mapOIDCProfileToUser: async (claims) => {
      // No id: the bot signs with EdDSA or ES256K, or `profile` is turned off.
      const member = claims.id && (await findMemberByTelegramId(claims.id));
      if (!member) {
        throw new APIError("FORBIDDEN", { message: "NOT_A_MEMBER" });
      }
      return { name: member.user_name };
    },
  },
});
```

The example uses membership to decide whether sign-in is allowed. If you also store a membership or internal user ID for authorization, keep that field at `input: false` and write it through trusted server code; ordinary mapper fields can also be supplied to Better Auth's generic user-update endpoint. See [Custom user data](./configuration.md#custom-user-data).

If an OIDC account was unlinked, the old user keeps their email. If no remaining linked Telegram account proves the identity, a later sign-in uses a new reserved placeholder (normally `<sub>.<random>@telegram-oidc.placeholder.invalid`; longer subjects use a bounded derived label) for a new user. The old email neither blocks sign-in nor reconnects the detached account. A remaining linked Telegram identity can still allow matching across methods, subject to the rules below. A custom mapper email follows your Better Auth account-linking policy.

## Use one user across sign-in methods

Since 3.2.0, a user can start with OIDC, the Login Widget or a Mini App and later sign in through another enabled Telegram method without creating another user. You do not need to return a shared email or `telegramId` from a mapper.

The plugin uses the verified Telegram profile `id`, then checks that a linked Telegram account still proves that identity. A profile field by itself is not enough, and multiple users claiming the same Telegram ID are rejected instead of choosing an owner. The new OIDC account keeps Telegram's `sub` as its account ID; existing account keys and users are not migrated.

This matching requires the Telegram columns (the Login Widget, Mini App or `botUsers` must be enabled), a database containing the existing user and linked account, and a verified OIDC token with the `profile` claim `id`. OIDC-only setups and tokens without that claim keep the normal OIDC behavior. Better Auth's `account.accountLinking.enabled: false` or `disableImplicitLinking: true` prevents automatic linking; signed-in users can use [explicit linking](#link-telegram-oidc-to-a-signed-in-user) when their policy permits it.

**Application validation.** Before a first cross-flow link, the plugin calls `user.validateUserInfo` for `link-account` and `sign-in`. Better Auth checks `sign-in` again during its normal continuation, so keep this callback repeatable. A refusal in the initial checks prevents the link; a later refusal or session failure can leave a successfully linked account in place, without issuing a session.

**Already have two users from older versions?** This update does not merge them or move an existing OIDC account. A stored OIDC account for the token's `sub` remains attached to its current user. Review both users and their application data before any manual reconciliation.

## Phone numbers

Set `requestPhone: true` to ask for the user's phone number:

```ts
import { telegram } from "better-auth-telegram";

export const telegramPlugin = telegram({
  // One bot for the Mini App and OIDC. The Mini App gives you the Telegram columns.
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  loginWidget: false,
  miniApp: { enabled: true },
  oidc: {
    enabled: true,
    clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
    requestPhone: true,
  },
});
```

What to expect:

- Telegram shows the user a **separate consent dialog** for the phone number.
- The number arrives as **digits only, without `+`**, for example `971577777777`.
- It is stored in `user.telegramPhoneNumber`, which only exists when the Login Widget, Mini App or `botUsers` is enabled. In OIDC-only mode the plugin warns at startup that the number won't be stored. If you need it there, read `claims.phone_number` in `mapOIDCProfileToUser` and return it in a field of your own (declared in Better Auth's `user.additionalFields`).
- If a later sign-in brings no phone number, the stored one is kept.
- We have not verified what Telegram sends when a user declines only the phone dialog.

Similarly, `requestBotAccess: true` asks the user to let your bot send them direct messages (Telegram's `telegram:bot_access` scope).

## Link Telegram OIDC to a signed-in user

A signed-in user can add Telegram OIDC as another sign-in method with Better Auth's `linkSocial`:

```ts
import { authClient } from "./auth-client";

export async function linkTelegramOIDC() {
  await authClient.linkSocial({
    provider: "telegram-oidc",
    callbackURL: "/settings",
  });
}
```

Better Auth only links an OAuth account when the provider confirms the email, or when you trust the provider, and only when the emails match unless you allow otherwise. Telegram has no email, so you must allow both:

```ts
// auth.ts
import { betterAuth } from "better-auth";
import { telegram } from "better-auth-telegram";

export const auth = betterAuth({
  account: {
    accountLinking: {
      trustedProviders: ["telegram-oidc"],
      allowDifferentEmails: true,
    },
  },
  plugins: [
    telegram({
      loginWidget: false,
      oidc: {
        enabled: true,
        clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
        clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
      },
    }),
  ],
});
```

Without these, the link fails and Better Auth redirects with `error=unable_to_link_account` or `error=email_does_not_match`. A trusted provider also lets Better Auth link a sign-in to an existing user with the same email. With the placeholder email that can't match anyone else; if your `mapOIDCProfileToUser` returns real emails, keep that in mind.

## Only allow existing users

`oidc.disableSignUp: true` lets existing users sign in with Telegram OIDC but never creates a new user. A Telegram user without an account is sent to your error page with `error=signup_disabled`.

## Sign in with an ID token you already have

If your app already has a Telegram ID token (for example from Telegram's own login library or a native app), you can send it to Better Auth's ID-token sign-in:

```ts
import { authClient } from "./auth-client";

export async function signInWithIdToken(token: string, nonce: string) {
  return await authClient.signIn.social({
    provider: "telegram-oidc",
    idToken: { token, nonce },
  });
}
```

The plugin checks the token exactly like in the redirect flow, and it **requires the `nonce`** the token carries (Better Auth itself treats the nonce as optional). Forged, expired, nonce-less or mismatched tokens get 401.

> **This is not replay protection.** The nonce comes from the request and is also inside the token, so anyone who captures a token can send it again until it expires: Telegram's 30-second lifetime plus 30 seconds of clock tolerance, so up to about a minute. Requiring the nonce only refuses tokens that were issued without one. In the redirect flow it's different: Better Auth creates the nonce on the server and ties it to that one sign-in.

This path is on by default, as for Better Auth's built-in providers. If you don't use it, turn it off with `oidc.disableIdTokenSignIn: true`. ID tokens sent to `/sign-in/social` or `/link-social` are then rejected with 404 `ID_TOKEN_NOT_SUPPORTED`, and only the redirect flow remains.

## Things to know about Telegram's OIDC

OIDC account keys always retain the original `sub`. If that subject cannot be used directly in the technical placeholder email, the plugin uses a bounded subject-derived label for the email only. An email label never proves account ownership.

Verified claims passed to your mapper have a nonempty string `sub`. The `aud` value is normalized to the configured client ID after checking that the token names no other audience, including when the JWT encodes that single audience as an array.

These come from Telegram's documentation and from testing against the live service on 2026-10-29. Where the two differ, the live behavior is noted.

- **`sub` is not the Telegram user ID, and it is different for each bot.** The same person gets another `sub` from another bot (Telegram's discovery document says `public`, which would mean the same `sub` everywhere; live, it differs). The plugin stores OIDC accounts by `sub`, so changing the OIDC bot changes the account key. In OIDC-only mode this creates another user. With the Telegram columns, matching can retain the user when a verified profile `id` and a remaining linked account prove the same identity. Keep one OIDC bot for the life of your app rather than relying on that fallback. The real Telegram user ID is the `id` claim.
- **The plugin exposes `id` as a string**, for example `"8306595751"`. Telegram's documentation shows a number, while the live tokens checked on 2026-10-29 used strings. The plugin accepts a positive safe-integer number or a canonical positive decimal string and normalizes it before calling your mapper. An absent `id` is allowed when the profile scope is unavailable; a present but malformed `id` rejects the token.
- **ID tokens live 30 seconds, and there is no refresh token.** There is also no UserInfo endpoint, so the access token is of no further use.
- **Token errors come back with HTTP 200** and an `error` field. The plugin treats them as failures; Better Auth then redirects with `error=invalid_code`.
- **Declining sends no callback.** If the user declines in the Telegram app, Telegram never redirects back to your site; the browser stays on `oauth.telegram.org`, which shows its account picker again. Don't build UI that waits for an "access denied" callback; keep a "Back" link on your own page instead.
- **The signing algorithm matters.** With EdDSA or ES256K (set in BotFather under Login Widget > Advanced), Telegram's docs say the `profile` and `phone` scopes are rejected. Live, the sign-in succeeds but the token contains no `id`, name, username or phone. The plugin logs a warning when `id` is missing. ES256K tokens can't be verified at all (Web Crypto doesn't support that curve). Use RS256 (the default) or ES256.
- **Signing key rotation.** When Telegram starts using a new signing key, sign-ins can fail for up to 30 seconds, until the plugin is allowed to download Telegram's key set again.

## Known limitations

- **Existing duplicate users are not automatically merged.** Matching across methods applies when there is no existing OIDC account for that `sub`. See [Use one user across sign-in methods](#use-one-user-across-sign-in-methods).
- **With Better Auth's `oauth-proxy` plugin**, the Telegram ID isn't copied onto the user: the token is checked on the server that exchanges the code, while the user is created on the other server.
- **Better Auth's `/account-info`** stops working for `telegram-oidc` about 30 seconds after sign-in, because the tokens expire and can't be refreshed. Read `telegramId`, `telegramUsername` and `telegramPhoneNumber` from the user instead.
- **With `session.cookieCache`**, Telegram fields changed by Better Auth's `/link-social` or `/unlink-account` show up in the session only when the cache expires. (The plugin's own `/telegram/link` and `/telegram/unlink` refresh the cookie immediately.)
- **Two-factor authentication is skipped**, as for Better Auth's other social sign-ins. See [Security: two-factor](./security.md#two-factor-authentication).
