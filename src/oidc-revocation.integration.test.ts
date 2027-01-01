// @vitest-environment node
import { afterEach, beforeEach, expect, it as test } from "vitest";
import type { TelegramOIDCMock } from "./testing/harness";
import {
  createMemoryAuth,
  mockTelegramOIDC,
  signInWithTelegramOIDC,
  signWidgetData,
  telegramClaims,
} from "./testing/harness";

let provider: TelegramOIDCMock;
beforeEach(async () => {
  provider = await mockTelegramOIDC();
});
afterEach(() => provider.restore());

test("refuses a returning OIDC user whose account is revoked during validateUserInfo", async () => {
  const { client, db } = createMemoryAuth(
    {
      loginWidget: false,
      oidc: { enabled: true, clientSecret: provider.clientSecret },
    },
    {
      account: { updateAccountOnSignIn: false },
      user: {
        validateUserInfo: async ({ user, source }, ctx) => {
          if (source.method === "oauth" && source.action === "sign-in") {
            const [account] = await ctx.context.internalAdapter.findAccounts(
              user.id!
            );
            await ctx.context.internalAdapter.deleteAccount(account!.id);
          }
        },
      },
    }
  );
  const first = await signInWithTelegramOIDC(client, provider);
  expect(first.location).toBe("/dashboard");
  client.clearCookies();
  const sessions = structuredClone(db.session);

  const { location } = await signInWithTelegramOIDC(client, provider);

  expect(location).toContain("error=ACCOUNT_NOT_LINKED");
  expect(db.account).toHaveLength(0);
  expect(db.session).toEqual(sessions);
  expect(client.hasSession()).toBe(false);
});

test("does not issue a first OIDC session after an account creation hook revokes the account", async () => {
  const { client, db } = createMemoryAuth(
    {
      loginWidget: false,
      oidc: { enabled: true, clientSecret: provider.clientSecret },
    },
    {
      databaseHooks: {
        account: {
          create: {
            after: async (account, ctx) => {
              await ctx!.context.internalAdapter.deleteAccount(account.id);
            },
          },
        },
      },
    }
  );
  const { location } = await signInWithTelegramOIDC(client, provider);
  expect(location).toContain("error=ACCOUNT_NOT_LINKED");
  expect(db.account).toHaveLength(0);
  expect(db.session).toHaveLength(0);
  expect(client.hasSession()).toBe(false);
});

test("refuses a revoked OIDC account after an optional profile update", async () => {
  const { client, db } = createMemoryAuth(
    {
      loginWidget: false,
      oidc: {
        enabled: true,
        clientSecret: provider.clientSecret,
        updateUserInfoOnSignIn: true,
      },
    },
    {
      databaseHooks: {
        user: {
          update: {
            before: async (_user, ctx) => {
              const account =
                await ctx!.context.internalAdapter.findAccountByKey({
                  providerId: "telegram-oidc",
                  accountId: "12224742808376279442",
                });
              await ctx!.context.internalAdapter.deleteAccount(account!.id);
              return false;
            },
          },
        },
      },
    }
  );
  expect((await signInWithTelegramOIDC(client, provider)).location).toBe(
    "/dashboard"
  );
  client.clearCookies();
  const sessionsBefore = structuredClone(db.session);
  const { location } = await signInWithTelegramOIDC(
    client,
    provider,
    telegramClaims({ name: "Updated name" })
  );
  expect(db.account).toHaveLength(0);
  expect(db.session).toEqual(sessionsBefore);
  expect(client.hasSession()).toBe(false);
  expect(location).toContain("error=ACCOUNT_NOT_LINKED");
});

test.each(["userId", "accountId", "providerId"])(
  "refuses a new OIDC user whose account %s an account hook changed",
  async (field) => {
    let otherUserId = "";
    const { client, db } = createMemoryAuth(
      { oidc: { enabled: true, clientSecret: provider.clientSecret } },
      {
        emailAndPassword: { enabled: true },
        databaseHooks: {
          account: {
            create: {
              before: async (account) =>
                account.providerId === "telegram-oidc"
                  ? {
                      data: {
                        [field]: field === "userId" ? otherUserId : "changed",
                      },
                    }
                  : undefined,
            },
          },
        },
      }
    );
    // Without a Telegram id of their own, they could be given this one.
    const other = await client.post("/sign-up/email", {
      email: "other@example.com",
      password: "correct-horse-battery",
      name: "Other",
    });
    otherUserId = other.json.user.id;
    client.clearCookies();
    const before = structuredClone({ user: db.user[0], session: db.session });

    const { location } = await signInWithTelegramOIDC(client, provider);

    expect(location).toContain("error=ACCOUNT_NOT_LINKED");
    expect(client.hasSession()).toBe(false);
    expect({ user: db.user[0], session: db.session }).toEqual(before);
  }
);

// Better Auth's rule, for which the peer range requires 1.7.17 or newer.
test("does not link OIDC once the session that started the link is revoked", async () => {
  const { auth, client, db } = createMemoryAuth(
    { oidc: { enabled: true, clientSecret: provider.clientSecret } },
    {
      session: { cookieCache: { enabled: true, maxAge: 300 } },
      account: { accountLinking: { trustedProviders: ["telegram-oidc"] } },
    }
  );
  await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
  const start = await client.post("/link-social", {
    provider: "telegram-oidc",
    callbackURL: "/settings",
  });
  const callbackURL = provider.authorize(start.json.url, telegramClaims());
  const { internalAdapter } = await auth.$context;
  await internalAdapter.deleteSession(db.session[0]!.token);

  const callback = await client.get(callbackURL);

  expect(callback.headers.get("location")).toContain(
    "error=unable_to_link_account"
  );
  expect(db.account.map((account) => account.providerId)).toEqual(["telegram"]);
  expect(db.session).toHaveLength(0);
});
