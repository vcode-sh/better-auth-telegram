# Users from bot updates

Often a person meets your bot before your app. The usual case is an invite link, `https://t.me/<bot>?start=<payload>`: your bot receives `/start <payload>` and has to attach the payload to a user who has never signed in.

`auth.api.resolveTelegramUser` finds that user, or creates them, with the same rules as a Mini App sign-in. Whichever comes first, the bot or the sign-in, there is one user. It starts no session: the person still signs in with the Mini App, Login Widget or OIDC.

## Turn it on

```ts
// auth.ts
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { telegram } from "better-auth-telegram";

export const auth = betterAuth({
  database: new DatabaseSync("./sqlite.db"),
  plugins: [
    telegram({
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      loginWidget: false,
      miniApp: { enabled: true },
      botUsers: { enabled: true },
    }),
  ],
});
```

It uses the [five Telegram columns](./installation.md#3-update-your-database). If the Login Widget or Mini App is on, you already have them. An OIDC-only app gets them with this option, so run `npx auth@1.7.32 migrate` (or `generate` for Prisma and Drizzle) before deploying it.

## Call it from your bot

Pass the Bot API [`User`](https://core.telegram.org/bots/api#user) as Telegram sent it. This webhook handles `/start` without a bot framework; with one, pass its `from` object the same way.

```ts
// telegram-webhook.ts
import type { TelegramBotUser } from "better-auth-telegram";
import { auth } from "./auth";
import { saveReferral } from "./referrals";

interface Update {
  message?: { from?: TelegramBotUser; sender_chat?: object; text?: string };
}

export async function telegramWebhook(request: Request) {
  // The secret_token you gave setWebhook. Without this check anyone can post
  // an update that claims to come from any Telegram user.
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (
    !secret ||
    request.headers.get("x-telegram-bot-api-secret-token") !== secret
  ) {
    return new Response(null, { status: 401 });
  }

  const { message } = (await request.json()) as Update;
  // With sender_chat set, `from` is a placeholder, not the person who wrote.
  if (message?.from && !message.sender_chat) {
    const [command, payload] = (message.text ?? "").split(" ");
    if (command === "/start" && payload) {
      const { user, created } = await auth.api.resolveTelegramUser({
        body: { user: message.from },
      });
      // Keep the first referral per user, so a resent update is harmless.
      await saveReferral({ userId: user.id, payload, isNewUser: created });
    }
  }
  return new Response(null, { status: 200 });
}
```

**Result:** `{ user, created }`. `created` is `true` only for the call that created the user. If a Mini App sign-in created them a moment earlier, it is `false`. Telegram sends an update again when your webhook fails, and the retry also gets `created: false`. For work that must not be lost, like the referral above, record it once per `user.id`, as above, instead of skipping it when `created` is `false`.

## You vouch for the identity

Login Widget and Mini App data carry a signature the plugin checks. A bot update carries none, so the plugin trusts what you pass:

- **Only pass a `User` from an update you received from Telegram**: through `getUpdates`, or a webhook checked with [`secret_token`](https://core.telegram.org/bots/api#setwebhook). Never pass an ID from a browser, a form or the `start` payload.
- **The endpoint has no HTTP route.** It has no path and is marked `SERVER_ONLY`. Don't wrap it in a route that accepts the user from the request.
- **Skip messages with `sender_chat`.** For messages sent on behalf of a chat, [Telegram fills `from` with a fake user](https://core.telegram.org/bots/api#message), shared by everyone who posts that way. The plugin refuses users with `is_bot: true`, which catches anonymous admins, but the field to check is `sender_chat`.
- **There is no rate limit**, since there is no route. Limit your webhook if you need one.

## What happens to the user

- **New user:** created with first and last name, a [placeholder email](./installation.md#placeholder-emails) and no photo (bot updates carry none). Change that with `botUsers.mapBotUserToUser`; a mapper written for `mapMiniAppDataToUser` also fits, so both ways in can store the same fields. See [Custom user data](./configuration.md#custom-user-data).
- **Existing user:** returned with name, image and email unchanged. `telegramUsername` is refreshed, as on every sign-in.
- **User known only from OIDC:** gets a `telegram` account linked, unless Better Auth's account-linking settings forbid it (401 `ACCOUNT_NOT_LINKED`). [How matching works](./oidc.md#use-one-user-across-sign-in-methods).
- **Your hooks run:** `databaseHooks`, and `user.validateUserInfo` with `source.method: "telegram-bot"`. For an existing user the action is `"sign-in"`, so a gate that refuses a user's sign-in also refuses this call.

Calls for the same Telegram ID wait for each other within one Better Auth instance. A bot running as a separate process relies on the database instead; see [Simultaneous first sign-ins on several servers](./security.md#simultaneous-first-sign-ins-on-several-servers).

## Errors

The call throws an `APIError` with `statusCode` and `body.code`:

| Status | Code | When |
|---|---|---|
| 400 | `INVALID_BOT_USER` | `user` is missing or malformed, or is a bot |
| 401 | `ACCOUNT_NOT_LINKED` | Linking to an existing OIDC user is not allowed |
| 403 | `BOT_USERS_DISABLED` | `botUsers.enabled` is not set |
| 403 | your code / `validation_failed` | `user.validateUserInfo` refused / threw |
| 403 | `USER_CREATION_REJECTED` / `ACCOUNT_CREATION_REJECTED` | A database hook refused the user / account |
| 404 | `USER_CREATION_DISABLED` | No such user and `autoCreateUser: false` |
| 422 | `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL` | The email your mapper returned belongs to another user |
