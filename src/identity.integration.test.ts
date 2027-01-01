// @vitest-environment node
/**
 * Lifecycle of the Telegram identity stored on the user (`telegramId`):
 * it must only ever be backed by a linked Telegram account, because the
 * Login Widget and Mini App sign users in by it.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  it as test,
} from "vitest";
import type { TelegramOIDCMock, TestClient } from "./testing/harness";
import {
  createClient,
  createMemoryAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  signWidgetData,
  telegramClaims,
} from "./testing/harness";

let telegramMock: TelegramOIDCMock;

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(() => {
  telegramMock.restore();
});

const TELEGRAM_ID = 8_306_595_751;

const options = () => ({
  oidc: { enabled: true, clientSecret: telegramMock.clientSecret },
  miniApp: { enabled: true },
});

const authOptions = {
  emailAndPassword: { enabled: true },
  account: {
    accountLinking: {
      allowDifferentEmails: true,
      trustedProviders: ["telegram-oidc"],
    },
  },
};

async function signUp(client: TestClient, email = "ann@example.com") {
  const response = await client.post("/sign-up/email", {
    email,
    password: "correct-horse-battery",
    name: "Ann",
  });
  if (response.status !== 200) {
    throw new Error(`sign-up failed: ${response.status} ${response.text}`);
  }
}

async function linkOIDC(client: TestClient, claims = telegramClaims()) {
  const link = await client.post("/link-social", {
    provider: "telegram-oidc",
    callbackURL: "/settings",
  });
  return client.get(telegramMock.authorize(link.json.url, claims));
}

function accountId(db: { account: Record<string, any>[] }, providerId: string) {
  return db.account.find((account) => account.providerId === providerId)!.id;
}

describe("removing a Telegram account revokes the Telegram identity", () => {
  it("does not let the Mini App sign back in after the OIDC account is unlinked", async () => {
    const { auth, client, db } = createMemoryAuth(options(), authOptions);
    await signUp(client);
    await linkOIDC(client);
    expect(db.user[0]!.telegramId).toBe("8306595751");
    const unlink = await client.post("/unlink-account", {
      accountId: accountId(db, "telegram-oidc"),
    });
    expect(unlink.status).toBe(200);
    expect(db.user[0]!.telegramId).toBeNull();
    const originalUserId = db.user[0]!.id;

    const miniApp = createClient(auth);
    const response = await miniApp.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: TELEGRAM_ID }),
    });

    expect(response.status).toBe(200);
    expect(response.json.user.id).not.toBe(originalUserId);
    expect((await miniApp.get("/get-session")).json.user.id).toBe(
      response.json.user.id
    );
  });

  it("keeps the identity while another account still proves the same Telegram user", async () => {
    const { client, db } = createMemoryAuth(options(), authOptions);
    await signUp(client);
    await linkOIDC(client, telegramClaims({ phone_number: "48572068680" }));
    await client.post(
      "/telegram/link",
      await signWidgetData({ id: TELEGRAM_ID })
    );

    const response = await client.post("/telegram/unlink", {});

    expect(response.status).toBe(200);
    expect(db.user[0]).toMatchObject({
      telegramId: "8306595751",
      telegramPhoneNumber: "48572068680",
    });
  });

  it("switches to the Telegram user the remaining OIDC account proves", async () => {
    const { client, db } = createMemoryAuth(options(), authOptions);
    await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42, username: "ann_42" })
    );
    await linkOIDC(client);
    expect(db.user[0]!.telegramId).toBe("42");

    await client.post("/unlink-account", {
      accountId: accountId(db, "telegram"),
    });

    expect(db.user[0]).toMatchObject({
      telegramId: "8306595751",
      telegramUsername: "ann",
    });
  });
});

describe("verified OIDC claims only apply to the user they prove", () => {
  it("does not copy them onto another user's session created in the same request", async () => {
    const state: { ann?: string; bob?: string; done: boolean } = {
      done: false,
    };
    const { auth, client, db } = createMemoryAuth(options(), {
      ...authOptions,
      databaseHooks: {
        session: {
          create: {
            // An app hook that starts a session for an unrelated user while
            // the OIDC callback request is still running.
            async after(session, context) {
              if (session.userId === state.ann && state.bob && !state.done) {
                state.done = true;
                await context!.context.internalAdapter.createSession(state.bob);
              }
            },
          },
        },
      },
    });
    // Ann: Login Widget (Telegram 42) plus an OIDC account for another
    // Telegram user, so her own telegramId stays 42.
    await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
    await linkOIDC(client);
    state.ann = db.user[0]!.id;
    const bobClient = createClient(auth);
    await signUp(bobClient, "bob@example.com");
    state.bob = db.user.find((user) => user.email === "bob@example.com")!.id;
    client.clearCookies();
    const bobSessionsBefore = db.session.filter(
      (session) => session.userId === state.bob
    ).length;

    const { location } = await signInWithTelegramOIDC(client, telegramMock);

    expect(location).toBe("/dashboard");
    expect(state.done).toBe(true);
    expect(
      db.session.filter((session) => session.userId === state.bob)
    ).toHaveLength(bobSessionsBefore + 1);
    const bob = db.user.find((user) => user.id === state.bob)!;
    expect(bob.telegramId ?? null).toBeNull();
  });
});

describe("validateUserInfo beyond sign-up", () => {
  it("runs for returning Login Widget sign-ins", async () => {
    const validateUserInfo = async ({
      source,
    }: {
      source: { action: string };
    }) => (source.action === "sign-in" ? { error: "suspended" } : undefined);
    const { client, db } = createMemoryAuth({}, { user: { validateUserInfo } });
    await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
    client.clearCookies();
    const sessionsBefore = db.session.length;

    const response = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("suspended");
    expect(client.hasSession()).toBe(false);
    expect(db.session).toHaveLength(sessionsBefore);
  });

  it("runs before /telegram/link links an account", async () => {
    const validateUserInfo = async ({
      source,
    }: {
      source: { action: string };
    }) =>
      source.action === "link-account" ? { error: "no_linking" } : undefined;
    const { client, db } = createMemoryAuth(
      {},
      { ...authOptions, user: { validateUserInfo } }
    );
    await signUp(client);

    const response = await client.post(
      "/telegram/link",
      await signWidgetData({ id: 42 })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("no_linking");
    expect(db.user[0]!.telegramId ?? null).toBeNull();
    expect(
      db.account.filter((account) => account.providerId === "telegram")
    ).toHaveLength(0);
  });

  it("sees a Mini App sign-in into an OIDC user as link-account by telegram-mini-app", async () => {
    const validateUserInfo = async ({
      source,
    }: {
      source: { action: string; method: string };
    }) =>
      source.action === "link-account" && source.method === "telegram-mini-app"
        ? { error: "no_linking" }
        : undefined;
    const { client, db } = createMemoryAuth(options(), {
      user: { validateUserInfo },
    });
    await signInWithTelegramOIDC(client, telegramMock);
    client.clearCookies();

    const response = await client.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: TELEGRAM_ID }),
    });

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("no_linking");
    expect(
      db.account.filter((account) => account.providerId === "telegram")
    ).toHaveLength(0);
  });

  it("rejects a sign-in when validateUserInfo throws", async () => {
    const { client } = createMemoryAuth(
      {},
      {
        user: {
          validateUserInfo: ({ source }: { source: { action: string } }) =>
            source.action === "sign-in"
              ? Promise.reject(new Error("policy service down"))
              : Promise.resolve(undefined),
        },
      }
    );
    await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
    client.clearCookies();

    const response = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("validation_failed");
  });
});

describe("placeholder emails cannot be claimed by other sign-up methods", () => {
  // Otherwise anyone could pre-register a Telegram user's placeholder address
  // with a password and block (or take over) that user's Telegram sign-up.
  it.each([
    "42@telegram.placeholder.invalid",
    "12224742808376279442@telegram-oidc.placeholder.invalid",
  ])("rejects an email/password sign-up as %s", async (email) => {
    const { client, db } = createMemoryAuth({}, authOptions);

    const response = await client.post("/sign-up/email", {
      email,
      password: "correct-horse-battery",
      name: "Squatter",
    });

    expect(response.status).toBe(400);
    expect(response.json.code).toBe("FAILED_TO_CREATE_USER");
    expect(db.user).toHaveLength(0);
  });

  it("answers 400 instead of a silent success when changing an email to one", async () => {
    const { client, db } = createMemoryAuth(
      {},
      {
        ...authOptions,
        user: {
          changeEmail: { enabled: true, updateEmailWithoutVerification: true },
        },
      }
    );
    await signUp(client);

    const response = await client.post("/change-email", {
      newEmail: "42@telegram.placeholder.invalid",
    });

    expect(response.status).toBe(400);
    expect(response.json.code).toBe("PLACEHOLDER_EMAIL_RESERVED");
    expect(db.user[0]!.email).toBe("ann@example.com");
  });
});

describe("duplicate Telegram account rows left by older versions", () => {
  it("sign their one owner in, and nobody once another user holds the same key", async () => {
    const { auth, client, db } = createMemoryAuth();
    const other = createClient(auth);
    const first = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );
    const second = await other.post(
      "/telegram/signin",
      await signWidgetData({ id: 43 })
    );
    db.account.push({ ...db.account[0]!, id: "duplicate-row" });
    client.clearCookies();

    const sameOwner = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );

    expect(sameOwner.status).toBe(200);
    expect(sameOwner.json.user.id).toBe(first.json.user.id);

    // The conflicting row is the third: the first two agree on the owner.
    db.account.push({
      ...db.account[0]!,
      id: "conflicting-row",
      userId: second.json.user.id,
    });
    client.clearCookies();
    const before = structuredClone(db);

    const ambiguous = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );

    expect(ambiguous.status).toBe(409);
    expect(ambiguous.json.code).toBe("TELEGRAM_ALREADY_LINKED_OTHER");
    expect(client.hasSession()).toBe(false);
    expect(db).toEqual(before);
  });
});

describe("a Telegram account that changes while its sign-in is running", () => {
  it.each(["deleted", "moved to another user"])(
    "gives no session when it is %s during validateUserInfo",
    async (change) => {
      let otherUserId = "";
      const { auth, client, db } = createMemoryAuth(
        {},
        {
          user: {
            validateUserInfo: async ({ user, source }, ctx) => {
              if (source.action !== "sign-in") {
                return;
              }
              const { internalAdapter } = ctx.context;
              const [account] = await internalAdapter.findAccounts(user.id!);
              await (change === "deleted"
                ? internalAdapter.deleteAccount(account!.id)
                : internalAdapter.updateAccount(account!.id, {
                    userId: otherUserId,
                  }));
            },
          },
        }
      );
      await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
      const other = await createClient(auth).post(
        "/telegram/signin",
        await signWidgetData({ id: 43 })
      );
      otherUserId = other.json.user.id;
      client.clearCookies();
      const sessions = structuredClone(db.session);

      const response = await client.post(
        "/telegram/signin",
        await signWidgetData({ id: 42 })
      );

      expect(response.status).toBe(401);
      expect(response.json.code).toBe("ACCOUNT_NOT_LINKED");
      expect(
        db.account.find((account) => account.accountId === "42")?.userId
      ).toBe(change === "deleted" ? undefined : otherUserId);
      expect(db.session).toEqual(sessions);
      expect(client.hasSession()).toBe(false);
    }
  );

  it.each([
    { profile: "outdated", profileAlreadyCurrent: false },
    { profile: "already current", profileAlreadyCurrent: true },
  ])(
    "gives no session when an account hook deletes it while the user profile is $profile",
    async ({ profileAlreadyCurrent }) => {
      let provingId = "";
      const { auth, client, db } = createMemoryAuth(
        {},
        {
          databaseHooks: {
            account: {
              update: {
                before: async (_account, ctx) => {
                  await ctx!.context.internalAdapter.deleteAccount(provingId);
                },
              },
            },
          },
        }
      );
      const first = await client.post(
        "/telegram/signin",
        await signWidgetData({ id: 42, username: "before" })
      );
      expect(first.status).toBe(200);
      provingId = db.account[0]!.id;
      if (profileAlreadyCurrent) {
        // Other sign-in methods can refresh the user before this account catches up.
        const context = await auth.$context;
        await context.internalAdapter.updateUser(first.json.user.id, {
          telegramUsername: "after",
        });
      }
      client.clearCookies();
      const sessions = structuredClone(db.session);

      const response = await client.post(
        "/telegram/signin",
        await signWidgetData({ id: 42, username: "after" })
      );

      expect(response.status).toBe(401);
      expect(response.json.code).toBe("ACCOUNT_NOT_LINKED");
      expect(db.account).toHaveLength(0);
      expect(db.session).toEqual(sessions);
      expect(client.hasSession()).toBe(false);
    }
  );
});

test("keeps the stored profile and an authenticated session when a username update is vetoed", async () => {
  const { client, db } = createMemoryAuth(
    {},
    {
      session: { cookieCache: { enabled: true } },
      databaseHooks: { user: { update: { before: async () => false } } },
    }
  );
  const first = await client.post(
    "/telegram/signin",
    await signWidgetData({ id: 42, username: "before" })
  );
  expect(first.status).toBe(200);
  const storedUser = structuredClone(db.user[0]);
  client.clearCookies();

  const response = await client.post(
    "/telegram/signin",
    await signWidgetData({ id: 42, username: "after" })
  );
  const session = await client.get("/get-session");

  // Preserve the existing contract: a metadata veto keeps the stored profile;
  // the independently proven account can still authorize this sign-in.
  expect(response.status).toBe(200);
  expect(response.json.user).toMatchObject({
    id: first.json.user.id,
    telegramId: "42",
    telegramUsername: "before",
  });
  expect(db.user).toEqual([storedUser]);
  expect(db.account[0]).toMatchObject({
    userId: first.json.user.id,
    telegramUsername: "after",
  });
  expect(session.status).toBe(200);
  expect(session.json.user).toMatchObject({
    id: first.json.user.id,
    telegramId: "42",
    telegramUsername: "before",
  });
  expect(db.session).toHaveLength(2);
});
