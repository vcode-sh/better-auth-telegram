// @vitest-environment node
/**
 * Login Widget sign-in, linking and unlinking, and the sign-up rules it
 * shares with the Mini App and bot users.
 */
import { APIError } from "better-auth/api";
import { describe, expect, it, it as test, vi } from "vitest";
import type { createBotUserEndpoints } from "./bot-user-endpoints";
import type { MemoryDB } from "./testing/harness";
import {
  createClient,
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  signWidgetData,
} from "./testing/harness";

const widgetUser = (id = 42, extra: Record<string, string | number> = {}) =>
  signWidgetData({ id, first_name: "Ann", username: "ann", ...extra });

const emailAndPassword = { enabled: true };

const signUp = (client: ReturnType<typeof createClient>) =>
  client.post("/sign-up/email", {
    email: "ann@example.com",
    password: "correct-horse-battery",
    name: "Ann",
  });

describe("Login Widget sign-in", () => {
  it("works on a SQL database with the schema Better Auth generates", async () => {
    const { client, rows } = await createSqliteAuth();

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(200);
    expect(client.hasSession()).toBe(true);
    expect(rows("user")).toMatchObject([
      {
        name: "Ann",
        email: "42@telegram.placeholder.invalid",
        emailVerified: 0,
        telegramId: "42",
        telegramUsername: "ann",
      },
    ]);
    expect(rows("account")).toMatchObject([
      { providerId: "telegram", accountId: "42" },
    ]);
  });

  it("returns the same user on the next sign-in and refreshes the username", async () => {
    const { client, db } = createMemoryAuth();
    const first = await client.post("/telegram/signin", await widgetUser());
    client.clearCookies();

    const response = await client.post(
      "/telegram/signin",
      await widgetUser(42, { username: "ann_new" })
    );

    expect(response.status).toBe(200);
    expect(response.json.user.id).toBe(first.json.user.id);
    expect(db.user).toHaveLength(1);
    expect(db.user[0]!.telegramUsername).toBe("ann_new");
    expect(db.account[0]!.telegramUsername).toBe("ann_new");
  });

  it("rewrites nothing when an unchanged user returns", async () => {
    const update = vi.fn();
    const { client } = await createSqliteAuth(
      {},
      {
        databaseHooks: {
          user: { update: { before: update } },
          account: { update: { before: update } },
        },
      }
    );
    const payloads = [
      await signWidgetData({ id: 42, username: "ann" }),
      // SQL stores the missing username as null, while the payload has none.
      await signWidgetData({ id: 43 }),
    ];

    const statuses: number[] = [];
    for (const payload of [...payloads, ...payloads]) {
      // biome-ignore lint/performance/noAwaitInLoops: the users must exist before they return
      statuses.push((await client.post("/telegram/signin", payload)).status);
    }

    expect(statuses).toEqual([200, 200, 200, 200]);
    expect(update).not.toHaveBeenCalled();
  });

  it("restores a missing telegramId on users that already have the account", async () => {
    const { client, db } = createMemoryAuth();
    await client.post("/telegram/signin", await widgetUser());
    db.user[0]!.telegramId = null;

    await client.post("/telegram/signin", await widgetUser());

    expect(db.user[0]!.telegramId).toBe("42");
  });

  it("rejects a payload signed with a different bot token", async () => {
    const { client, db } = createMemoryAuth();

    const response = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 }, "999:other-bot-token")
    );

    expect(response.status).toBe(401);
    expect(response.json.code).toBe("INVALID_AUTHENTICATION");
    expect(client.hasSession()).toBe(false);
    expect(db.user).toHaveLength(0);
  });

  it("answers 400 for a payload without the signed fields", async () => {
    const { client } = createMemoryAuth();

    const response = await client.post("/telegram/signin", { id: 42 });

    expect(response.status).toBe(400);
    expect(response.json.code).toBe("INVALID_AUTH_DATA");
  });

  it("answers 404 when auto-create is disabled", async () => {
    const { client, db } = createMemoryAuth({ autoCreateUser: false });

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(404);
    expect(response.json.code).toBe("USER_CREATION_DISABLED");
    expect(db.user).toHaveLength(0);
  });

  it("answers 401 without a session cookie when a database hook vetoes the session", async () => {
    const { client } = createMemoryAuth(
      {},
      { databaseHooks: { session: { create: { before: async () => false } } } }
    );

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(401);
    expect(response.json.code).toBe("FAILED_TO_CREATE_SESSION");
    expect(client.hasSession()).toBe(false);
  });
});

test("refuses data signed with an empty key when the bot token is missing", async () => {
  // Anyone can compute that signature.
  const { client, db } = createMemoryAuth({
    botToken: "",
    miniApp: { enabled: true },
  });
  const initData = await signInitData({ id: 42 }, {}, "");

  const responses = [
    await client.post("/telegram/signin", await signWidgetData({ id: 42 }, "")),
    await client.post("/telegram/miniapp/signin", { initData }),
    await client.post("/telegram/miniapp/validate", { initData }),
  ];

  expect(responses.map(({ status, json }) => [status, json.code])).toEqual(
    new Array(3).fill([500, "BOT_TOKEN_REQUIRED"])
  );
  expect(db.user).toHaveLength(0);
});

describe("linking and unlinking Telegram", () => {
  it("changes the signed-in user's accounts and the cached session with them", async () => {
    const { client, db } = createMemoryAuth(
      {},
      {
        emailAndPassword,
        session: { cookieCache: { enabled: true, maxAge: 300 } },
      }
    );
    await signUp(client);
    const state = async () => ({
      accounts: db.account.map((account) => account.providerId).sort(),
      stored: db.user[0]!.telegramId,
      session: (await client.get("/get-session")).json.user.telegramId,
    });

    const link = await client.post("/telegram/link", await widgetUser());
    const linked = await state();
    const unlink = await client.post("/telegram/unlink", {});
    const unlinked = await state();
    const again = await client.post("/telegram/unlink", {});

    expect([link.status, unlink.status]).toEqual([200, 200]);
    expect(linked).toEqual({
      accounts: ["credential", "telegram"],
      stored: "42",
      session: "42",
    });
    expect(unlinked).toEqual({
      accounts: ["credential"],
      stored: null,
      session: null,
    });
    expect([again.status, again.json.code]).toEqual([404, "NOT_LINKED"]);
  });

  // Numeric ids: a session's user id and an account's userId must still match.
  it("lets only the user who proved a Telegram id by OIDC link it", async () => {
    const oidc = await mockTelegramOIDC();
    try {
      const { auth, client, rows } = await createSqliteAuth(
        { oidc: { enabled: true, clientSecret: oidc.clientSecret } },
        {
          emailAndPassword,
          account: { accountLinking: { disableImplicitLinking: true } },
          advanced: { database: { generateId: "serial" } },
        }
      );
      const other = createClient(auth);
      await signUp(other);
      await signInWithTelegramOIDC(client, oidc);
      const linkAs = async (who: typeof client) => {
        const { status, json } = await who.post(
          "/telegram/link",
          await widgetUser(8_306_595_751)
        );
        return [status, json.code];
      };

      // First only the OIDC user's profile holds the id, then an account too.
      expect(await linkAs(other)).toEqual([
        409,
        "TELEGRAM_ALREADY_LINKED_OTHER",
      ]);
      expect(await linkAs(client)).toEqual([200, undefined]);
      expect(await linkAs(other)).toEqual([
        409,
        "TELEGRAM_ALREADY_LINKED_OTHER",
      ]);
      expect(await linkAs(client)).toEqual([
        409,
        "TELEGRAM_ALREADY_LINKED_SELF",
      ]);
      expect(rows("account").map((account) => account.providerId)).toEqual([
        "credential",
        "telegram-oidc",
        "telegram",
      ]);
    } finally {
      oidc.restore();
    }
  });

  it.each([
    ["allowUserToLink: false", { allowUserToLink: false }, {}],
    [
      "accountLinking.enabled: false",
      {},
      { account: { accountLinking: { enabled: false } } },
    ],
  ])("refuses to link with %s", async (_case, pluginOptions, authOptions) => {
    const { client, db } = createMemoryAuth(pluginOptions, {
      emailAndPassword,
      ...authOptions,
    });
    await signUp(client);

    const response = await client.post("/telegram/link", await widgetUser());

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("LINKING_DISABLED");
    expect(db.account.map((account) => account.providerId)).toEqual([
      "credential",
    ]);
  });

  // Catches: unlink removing only the first row while a duplicate (left by
  // v2, or by a cross-server race) keeps proving telegramId, so the
  // "unlinked" Telegram user can still sign in.
  it("removes every Telegram row on unlink, including duplicates", async () => {
    const { client, db } = createMemoryAuth({}, { emailAndPassword });
    await signUp(client);
    await client.post("/telegram/link", await widgetUser());
    const userId = db.user[0]!.id;
    const original = db.account.find(
      (account) => account.providerId === "telegram"
    )!;
    db.account.push({ ...original, id: "duplicate-telegram-row" });

    const response = await client.post("/telegram/unlink", {});
    client.clearCookies();
    const again = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.json.user.id).not.toBe(userId);
  });

  it("refuses to unlink the user's only account", async () => {
    const { client, db } = createMemoryAuth();
    await client.post("/telegram/signin", await widgetUser());

    const response = await client.post("/telegram/unlink", {});

    expect(response.status).toBe(400);
    expect(response.json.code).toBe("CANNOT_UNLINK_LAST_ACCOUNT");
    expect(db.account).toHaveLength(1);
  });

  it("refuses to unlink with a session older than a day", async () => {
    // A stolen old session must not be able to strip the Telegram login.
    const { client, db } = createMemoryAuth({}, { emailAndPassword });
    await signUp(client);
    await client.post("/telegram/link", await widgetUser());
    db.session[0]!.createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

    const response = await client.post("/telegram/unlink", {});

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("SESSION_NOT_FRESH");
    expect(db.account).toHaveLength(2);
  });

  // Catches: a permanent dead end. The user who unlinked keeps the
  // placeholder email (unique), so the Telegram user could never sign up
  // again; they get a new user with another reserved placeholder instead.
  it("lets a Telegram user sign up again after unlinking their only account", async () => {
    const { client, rows } = await createSqliteAuth(
      {},
      { account: { accountLinking: { allowUnlinkingAll: true } } }
    );
    const first = await client.post("/telegram/signin", await widgetUser());
    await client.post("/telegram/unlink", {});
    client.clearCookies();

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(200);
    expect(response.json.user.id).not.toBe(first.json.user.id);
    expect(response.json.user.telegramId).toBe("42");
    expect(response.json.user.email).toMatch(
      /^42\.[a-z0-9]+@telegram\.placeholder\.invalid$/u
    );
    expect(rows("user")).toHaveLength(2);
  });
});

describe("sign-up rules of every flow", () => {
  type Auth = ReturnType<typeof createMemoryAuth>["auth"];
  const person = {
    id: 42,
    first_name: "Ann",
    last_name: "Example",
    username: "ann",
  };
  const photo_url = "https://t.me/i/userpic/320/ann.jpg";
  const flows = [
    {
      method: "telegram-login-widget",
      image: photo_url,
      run: async (auth: Auth) =>
        createClient(auth).post(
          "/telegram/signin",
          await signWidgetData({ ...person, photo_url })
        ),
    },
    {
      method: "telegram-mini-app",
      image: photo_url,
      run: async (auth: Auth) =>
        createClient(auth).post("/telegram/miniapp/signin", {
          initData: await signInitData({ ...person, photo_url }),
        }),
    },
    {
      method: "telegram-bot",
      image: undefined,
      run: (auth: Auth) =>
        (
          auth.api as unknown as ReturnType<typeof createBotUserEndpoints>
        ).resolveTelegramUser({ body: { user: person } }),
    },
  ];

  // #53: apps write async mappers (a database lookup, say). Catches: the
  // mapper's Promise spread as if it were the profile, dropping every field.
  it.each(flows)(
    "$method: an async mapper adds declared fields, keeps the defaults and cannot set server-owned ones",
    async ({ image, run }) => {
      const mapper = async ({ id }: { id: number }) => {
        await Promise.resolve();
        return {
          memberId: id * 10,
          email: "ann@example.com",
          id: "chosen-id",
          emailVerified: true,
          role: "admin",
        };
      };
      const { auth, db } = createMemoryAuth(
        {
          mapTelegramDataToUser: mapper,
          miniApp: { enabled: true, mapMiniAppDataToUser: mapper },
          botUsers: { enabled: true, mapBotUserToUser: mapper },
        },
        {
          user: {
            additionalFields: {
              memberId: { type: "number", required: true },
              role: { type: "string", required: false, input: false },
            },
          },
        }
      );

      await run(auth);

      const [user] = db.user;
      expect(user).toMatchObject({
        memberId: 420,
        email: "ann@example.com",
        emailVerified: false,
        name: "Ann Example",
        telegramId: "42",
        telegramUsername: "ann",
      });
      expect(user!.image ?? undefined).toBe(image);
      expect(user!.id).not.toBe("chosen-id");
      expect(user!.role ?? null).toBeNull();
    }
  );

  it.each(flows)(
    "$method: user.validateUserInfo sees the method and can refuse the sign-up",
    async ({ method, run }) => {
      const sources: unknown[] = [];
      const { auth, db } = createMemoryAuth(
        { miniApp: { enabled: true }, botUsers: { enabled: true } },
        {
          user: {
            validateUserInfo: ({ source }) => {
              sources.push(source);
              return { error: "not_invited" };
            },
          },
        }
      );

      // The HTTP flows answer 403; the server-only call throws it.
      const refusal = await run(auth).catch((error) => ({
        status: error.statusCode,
        json: error.body,
      }));

      expect(refusal).toMatchObject({
        status: 403,
        json: { code: "not_invited" },
      });
      expect(sources).toEqual([
        expect.objectContaining({ action: "create-user", method }),
      ]);
      expect(db.user).toHaveLength(0);
    }
  );

  it("lets a mapper refuse the sign-in by throwing an APIError", async () => {
    const { client, db } = createMemoryAuth({
      mapTelegramDataToUser: () =>
        Promise.reject(new APIError("FORBIDDEN", { code: "NOT_A_MEMBER" })),
    });

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("NOT_A_MEMBER");
    expect(client.hasSession()).toBe(false);
    expect(db.user).toHaveLength(0);
  });

  // Better Auth's /sign-up/email answers the same.
  it("refuses a mapped email another user has", async () => {
    const { auth, client, rows } = await createSqliteAuth(
      { mapTelegramDataToUser: () => ({ email: "ann@example.com" }) },
      { emailAndPassword }
    );
    await signUp(createClient(auth));

    const response = await client.post("/telegram/signin", await widgetUser());

    expect(response.status).toBe(422);
    expect(response.json.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
    expect(client.hasSession()).toBe(false);
    expect(rows("account").map((account) => account.providerId)).toEqual([
      "credential",
    ]);
  });
});

describe("another server creating the same Telegram user first", () => {
  // Server B signs the user up while server A is creating them; on SQL the
  // unique user.email makes A's insert fail. The hook stands in for that
  // database error, which the memory adapter can't raise.
  async function signInWhileRacing(failure: Error) {
    const db: MemoryDB = {
      user: [],
      session: [],
      account: [],
      verification: [],
    };
    const serverB = createMemoryAuth({}, {}, db);
    const { client } = createMemoryAuth(
      {},
      {
        databaseHooks: {
          user: {
            create: {
              async before() {
                await serverB.client.post(
                  "/telegram/signin",
                  await widgetUser()
                );
                throw failure;
              },
            },
          },
        },
      },
      db
    );
    const response = await client.post("/telegram/signin", await widgetUser());
    return { client, db, response };
  }

  it("signs in as the user the other server created", async () => {
    const { db, response } = await signInWhileRacing(
      new Error(
        'duplicate key value violates unique constraint "user_email_key"'
      )
    );

    expect(response.status).toBe(200);
    expect(db.user).toHaveLength(1);
    expect(response.json.user.id).toBe(db.user[0]!.id);
  });

  it("does not turn an application refusal into a sign-in", async () => {
    const { client, db, response } = await signInWhileRacing(
      new APIError("FORBIDDEN", { code: "INVITE_REVOKED" })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("INVITE_REVOKED");
    expect(client.hasSession()).toBe(false);
    // Only server B's permitted sign-in may have created a session.
    expect(db.session).toHaveLength(1);
  });
});
