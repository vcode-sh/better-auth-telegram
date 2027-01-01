// Compiled against the built package (dist/) by `npm run test:types`.
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import type { TelegramBotUser, TelegramOIDCClaims } from "better-auth-telegram";
import { telegram } from "better-auth-telegram";
import { telegramClient } from "better-auth-telegram/client";

type IsAny<T> = 0 extends 1 & T ? true : false;
/** Fails to compile when T resolved to `any` (i.e. a type did not resolve). */
function typed<T>(_value: T, ..._check: IsAny<T> extends true ? [never] : []) {
  return _value;
}

const auth = betterAuth({
  plugins: [
    telegram({ botToken: "1:x", botUsername: "bot", oidc: { enabled: true } }),
  ],
});

// Server endpoints are typed (optional because flows can be disabled).
typed(auth.api.signInWithTelegram);
typed(auth.api.signInWithMiniApp);
export const signInPath = auth.api.signInWithTelegram?.path satisfies
  | "/telegram/signin"
  | undefined;

// Always callable, unlike the HTTP endpoints, and never on the client.
export async function botUsers() {
  const { user, created } = await auth.api.resolveTelegramUser({
    body: { user: { id: 7, is_bot: false, first_name: "Ann" } },
  });
  typed(created) satisfies boolean;
  typed(user.id) satisfies string;
  typed(user.telegramId) satisfies string | null | undefined;
  await auth.api.resolveTelegramUser({
    // @ts-expect-error Bot API ids are numbers
    body: { user: { id: "7", first_name: "Ann" } },
  });
}

// One mapper can serve the Mini App and the bot.
const language = (user: TelegramBotUser) => ({ language: user.language_code });
export const sharedMapper = telegram({
  miniApp: { enabled: true, mapMiniAppDataToUser: language },
  botUsers: { enabled: true, mapBotUserToUser: language },
});

// The module augmentation types getPlugin("telegram").
export async function pluginRegistry() {
  const ctx = await auth.$context;
  const plugin = typed(ctx.getPlugin("telegram"));
  return plugin?.id satisfies "telegram" | undefined;
}

// Client actions are typed.
const client = createAuthClient({ plugins: [telegramClient()] });
typed(client.signInWithTelegram);
typed(client.signInWithTelegramOIDC);
// @ts-expect-error resolving a bot user has no HTTP route to call
export const notOnClient = client.resolveTelegramUser;

// The verified mapper profile normalizes Telegram numeric IDs to strings.
export const id: TelegramOIDCClaims["id"] = "8306595751";
// @ts-expect-error the id claim is a string, never a number
export const numericId: TelegramOIDCClaims["id"] = 8306595751;

// The Telegram columns are part of the inferred user, on the server...
type ServerSession = typeof auth.$Infer.Session;
export function serverFields(session: ServerSession) {
  return [
    typed(session.user.telegramId) satisfies string | null | undefined,
    typed(session.user.telegramUsername) satisfies string | null | undefined,
    typed(session.user.telegramPhoneNumber) satisfies string | null | undefined,
  ];
}
export async function getSessionFields() {
  const session = await auth.api.getSession({ headers: new Headers() });
  return typed(session?.user.telegramId) satisfies string | null | undefined;
}

// ...and on the client.
export function clientFields() {
  const user = client.useSession.get().data?.user;
  return [
    typed(user?.telegramId) satisfies string | null | undefined,
    typed(user?.telegramUsername) satisfies string | null | undefined,
  ];
}
export const clientInferred = (
  session: typeof client.$Infer.Session
): string | null | undefined => typed(session.user.telegramPhoneNumber);

// Widgets accept an id (the 2.x signature) or an element, and return a handle.
export async function widgets(element: HTMLElement) {
  const widget = await client.initTelegramWidget("login", {}, () => undefined);
  widget.destroy();
  await client.initTelegramWidget(element, { size: "small" }, async () => {
    // onAuth may be async
  });
  const redirect = await client.initTelegramWidgetRedirect(element, "/cb");
  redirect.destroy();
}

// These calls compile against the published declarations, not source types.
// A function typed with `any` arguments still passes typed(function), so also
// check the input and result contracts consumers rely on.
export async function signInContract() {
  const result = await client.signInWithTelegram({
    id: 42,
    first_name: "Ann",
    auth_date: 1_761_730_000,
    hash: "signed-payload",
  });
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
}
