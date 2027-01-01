// Types an app relies on, compiled against the published declarations (dist/)
// by `npm run test:types`. Runtime behavior belongs in src/*.test.ts.
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import type {
  TelegramAuthData,
  TelegramBotUser,
  TelegramOIDCClaims,
} from "better-auth-telegram";
import { telegram } from "better-auth-telegram";
import {
  TELEGRAM_ERROR_CODES,
  telegramClient,
} from "better-auth-telegram/client";

type IsAny<T> = 0 extends 1 & T ? true : false;
/** Fails to compile when T resolved to `any` (i.e. a type did not resolve). */
function typed<T>(_value: T, ..._check: IsAny<T> extends true ? [never] : []) {
  return _value;
}

// Environment variables may be undefined: a missing one is a startup warning.
const auth = betterAuth({
  account: { accountLinking: { trustedProviders: ["telegram-oidc"] } },
  user: {
    additionalFields: { language: { type: "string", required: false } },
  },
  plugins: [
    telegram({
      botToken: process.env.TELEGRAM_BOT_TOKEN,
      botUsername: process.env.TELEGRAM_BOT_USERNAME,
      mapTelegramDataToUser: (data) => ({
        name: typed(data.username) ?? typed(data.first_name),
      }),
      oidc: {
        enabled: true,
        clientId: process.env.TELEGRAM_OIDC_CLIENT_ID,
        clientSecret: process.env.TELEGRAM_OIDC_CLIENT_SECRET,
        requestPhone: true,
        mapOIDCProfileToUser: (claims) => ({
          name: typed(claims.preferred_username) ?? typed(claims.name),
        }),
      },
    }),
  ],
});

// One mapper can serve the Mini App and the bot.
const language = (user: TelegramBotUser) => ({ language: user.language_code });
export const sharedMapper = telegram({
  loginWidget: false,
  miniApp: { enabled: true, mapMiniAppDataToUser: language },
  botUsers: { enabled: true, mapBotUserToUser: language },
});

// The verified mapper profile normalizes Telegram numeric IDs to strings.
export const id: TelegramOIDCClaims["id"] = "8306595751";
// @ts-expect-error the id claim is a string, never a number
export const numericId: TelegramOIDCClaims["id"] = 8306595751;

// Server endpoints are typed (optional because flows can be disabled).
export const signInPath = typed(auth.api.signInWithTelegram?.path) satisfies
  | "/telegram/signin"
  | undefined;

// Always callable, unlike the HTTP endpoints, and never on the client.
export async function botUsers(from: TelegramBotUser) {
  const { user, created } = await auth.api.resolveTelegramUser({
    body: { user: from },
  });
  typed(created) satisfies boolean;
  typed(user.id) satisfies string;
  typed(user.telegramId) satisfies string | null | undefined;
  await auth.api.resolveTelegramUser({
    // @ts-expect-error Bot API ids are numbers
    body: { user: { id: "7", first_name: "Ann" } },
  });
}

// The module augmentation types getPlugin("telegram").
export async function pluginRegistry() {
  const ctx = await auth.$context;
  const plugin = typed(ctx.getPlugin("telegram"));
  return plugin?.id satisfies "telegram" | undefined;
}

// The Telegram columns are part of the inferred user, on the server...
export function serverFields(session: typeof auth.$Infer.Session) {
  typed(session.user.telegramId) satisfies string | null | undefined;
  typed(session.user.telegramUsername) satisfies string | null | undefined;
  typed(session.user.telegramPhoneNumber) satisfies string | null | undefined;
}
export async function getSessionFields() {
  const session = await auth.api.getSession({ headers: new Headers() });
  return typed(session?.user.telegramId) satisfies string | null | undefined;
}

// ...and on the client.
const client = createAuthClient({ plugins: [telegramClient()] });
export function clientFields(session: typeof client.$Infer.Session) {
  typed(session.user.telegramPhoneNumber) satisfies string | null | undefined;
  const user = client.useSession.get().data?.user;
  typed(user?.telegramId) satisfies string | null | undefined;
  typed(user?.telegramUsername) satisfies string | null | undefined;
}
// @ts-expect-error resolving a bot user has no HTTP route to call
export const notOnClient = client.resolveTelegramUser;

// Widgets accept an id (the 2.x signature) or an element, and return a handle.
// `onAuth` receives what the sign-in and link actions accept.
export async function widgets(element: HTMLElement) {
  const widget = await client.initTelegramWidget("login", {}, (data) => {
    typed(data) satisfies TelegramAuthData;
  });
  widget.destroy();
  await client.initTelegramWidget(element, { size: "small" }, async (data) => {
    await client.linkTelegram(data);
  });
  const redirect = await client.initTelegramWidgetRedirect(element, "/cb");
  redirect.destroy();
}

// A function typed with `any` arguments still passes typed(function), so check
// the input and result contracts.
export async function signInContract(data: TelegramAuthData) {
  const result = await client.signInWithTelegram(data, { disableSignal: true });
  if (result.error) {
    typed(result.error.code) satisfies string | undefined;
  } else {
    typed(result.data.user.telegramId) satisfies string | null | undefined;
    typed(result.data.session.token) satisfies string;
  }
  await client.signInWithTelegram({
    // @ts-expect-error raw Widget IDs are numbers, unlike normalized OIDC IDs
    id: "42",
    first_name: "Ann",
    auth_date: 1,
    hash: "x",
  });
  // @ts-expect-error Mini App sign-in accepts the raw signed string, not parsed data
  await client.signInWithMiniApp({ user: { id: 42 } });
  const miniApp = await client.autoSignInFromMiniApp();
  typed(miniApp.data?.user.name) satisfies string | undefined;
}

export async function otherActions() {
  const unlink = await client.unlinkTelegram();
  typed(unlink.data?.success) satisfies boolean | undefined;
  typed(TELEGRAM_ERROR_CODES.CANNOT_UNLINK_LAST_ACCOUNT.code) satisfies string;
  const config = await client.getTelegramConfig();
  typed(config.data?.botUsername) satisfies string | undefined;
  const validation = await client.validateMiniApp("raw-signed-init-data");
  typed(validation.data?.valid) satisfies boolean | undefined;
  const oidc = await client.signInWithTelegramOIDC({ callbackURL: "/home" });
  typed(oidc.data?.url) satisfies string | undefined;
}

// Better Auth's own social actions accept the plugin's provider id.
export async function socialActions(token: string, nonce: string) {
  const provider = "telegram-oidc";
  await client.signIn.social({ provider, idToken: { token, nonce } });
  await client.linkSocial({ provider, callbackURL: "/settings" });
}
