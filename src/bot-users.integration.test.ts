// @vitest-environment node
import { setTimeout } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import type { createBotUserEndpoints } from "./bot-user-endpoints";
import type { MemoryDB } from "./testing/harness";
import {
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
} from "./testing/harness";

const botUsers = { enabled: true };
/** `message.from` of a private `/start`, as the Bot API documents it. */
const from = {
  id: 7,
  is_bot: false,
  first_name: "Ann",
  last_name: "Lee",
  username: "ann",
  language_code: "pl",
};

/** The harness erases plugin types; test-d/consumer.ts checks the inferred ones. */
const botApi = (auth: { api: unknown }) =>
  auth.api as ReturnType<typeof createBotUserEndpoints>;

const isEmpty = (db: MemoryDB) =>
  db.user.length + db.account.length + db.session.length === 0;

describe("auth.api.resolveTelegramUser", () => {
  it("creates the user and account on a SQL database, without a session", async () => {
    const { auth, rows } = await createSqliteAuth({ botUsers });

    const result = await botApi(auth).resolveTelegramUser({
      body: { user: from },
    });

    expect(result.created).toBe(true);
    expect(result.user).toMatchObject({
      name: "Ann Lee",
      email: "7@telegram.placeholder.invalid",
      emailVerified: false,
      telegramId: "7",
      telegramUsername: "ann",
    });
    expect(rows("user").map((user) => user.id)).toEqual([result.user.id]);
    expect(rows("account")).toMatchObject([
      { providerId: "telegram", accountId: "7", userId: result.user.id },
    ]);
    expect(rows("session")).toHaveLength(0);
  });

  it("returns the same user later, with the current username and the stored name", async () => {
    const { auth, db } = createMemoryAuth({ botUsers });
    const first = await botApi(auth).resolveTelegramUser({
      body: { user: from },
    });

    const again = await botApi(auth).resolveTelegramUser({
      body: { user: { id: 7, first_name: "Renamed", username: "ann_new" } },
    });

    expect(again.created).toBe(false);
    expect(again.user).toMatchObject({
      id: first.user.id,
      name: "Ann Lee",
      telegramUsername: "ann_new",
    });
    expect(db.user).toHaveLength(1);
    expect(db.account).toHaveLength(1);
  });

  it("produces one user when /start races the first Mini App sign-in", async () => {
    // Hold the first creation until the Mini App request is also past its
    // checks, so both are between lookup and insert unless one waits.
    let miniAppArrived!: () => void;
    const arrival = new Promise<void>((resolve) => {
      miniAppArrived = resolve;
    });
    const { auth, client, db } = createMemoryAuth(
      {
        botUsers,
        miniApp: {
          enabled: true,
          mapMiniAppDataToUser: () => {
            miniAppArrived();
            return {};
          },
        },
      },
      {
        databaseHooks: {
          user: {
            create: {
              async before() {
                await arrival;
                await setTimeout(20);
              },
            },
          },
        },
      }
    );
    const initData = await signInitData({ id: 7 });

    const [resolved, signedIn] = await Promise.all([
      botApi(auth).resolveTelegramUser({ body: { user: from } }),
      client.post("/telegram/miniapp/signin", { initData }),
    ]);

    expect(signedIn.status).toBe(200);
    expect(signedIn.json.user.id).toBe(resolved.user.id);
    expect(db.user).toHaveLength(1);
    expect(db.account).toHaveLength(1);
  });

  it("gives an OIDC-only app the columns that let OIDC find the bot's user", async () => {
    const provider = await mockTelegramOIDC();
    try {
      const { auth, client, rows } = await createSqliteAuth({
        botUsers,
        loginWidget: false,
        oidc: { enabled: true, clientSecret: provider.clientSecret },
      });
      const { user } = await botApi(auth).resolveTelegramUser({
        body: { user: { ...from, id: 8_306_595_751 } },
      });

      await signInWithTelegramOIDC(client, provider);

      const session = await client.get("/get-session");
      expect(session.json.user.id).toBe(user.id);
      expect(rows("user")).toHaveLength(1);
    } finally {
      provider.restore();
    }
  });

  it("stores declared fields from mapBotUserToUser and drops server-owned ones", async () => {
    const { auth, db } = createMemoryAuth(
      {
        botUsers: {
          enabled: true,
          mapBotUserToUser: async (user) => ({
            language: user.language_code,
            role: "admin",
          }),
        },
      },
      {
        user: {
          additionalFields: {
            language: { type: "string", required: false },
            role: { type: "string", required: false, input: false },
          },
        },
      }
    );

    await botApi(auth).resolveTelegramUser({ body: { user: from } });

    expect(db.user[0]).toMatchObject({ language: "pl", name: "Ann Lee" });
    expect(db.user[0]!.role ?? null).toBeNull();
  });

  it("respects autoCreateUser: false but still finds existing users", async () => {
    const open = createMemoryAuth({ botUsers });
    const { user } = await botApi(open.auth).resolveTelegramUser({
      body: { user: from },
    });
    const { auth, db } = createMemoryAuth(
      { botUsers, autoCreateUser: false },
      {},
      open.db
    );

    const known = await botApi(auth).resolveTelegramUser({
      body: { user: from },
    });

    expect(known).toMatchObject({ created: false, user: { id: user.id } });
    await expect(
      botApi(auth).resolveTelegramUser({ body: { user: { ...from, id: 8 } } })
    ).rejects.toMatchObject({
      statusCode: 404,
      body: { code: "USER_CREATION_DISABLED" },
    });
    expect(db.user).toHaveLength(1);
  });

  it("runs user.validateUserInfo with the bot as the method", async () => {
    const validateUserInfo = vi.fn(async () => ({ error: "not_invited" }));
    const { auth, db } = createMemoryAuth(
      { botUsers },
      { user: { validateUserInfo } }
    );

    await expect(
      botApi(auth).resolveTelegramUser({ body: { user: from } })
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "not_invited" },
    });
    expect(validateUserInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({
          action: "create-user",
          method: "telegram-bot",
        }),
      }),
      expect.anything()
    );
    expect(isEmpty(db)).toBe(true);
  });

  // Anonymous group admins all arrive as the same fake bot user in `from`
  // (https://core.telegram.org/bots/api#message): resolving it would put
  // everyone who posts that way into one account.
  it.each([
    ["a bot", { ...from, is_bot: true }],
    ["a string id", { ...from, id: "7" }],
    ["a chat id", { ...from, id: -100_123 }],
    ["no first name", { id: 7 }],
    ["a non-string username", { ...from, username: 42 }],
    ["null", null],
    ["nothing", undefined],
  ])("refuses %s", async (_case, user) => {
    const { auth, db } = createMemoryAuth({ botUsers });

    await expect(
      botApi(auth).resolveTelegramUser({ body: { user } as never })
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "INVALID_BOT_USER" },
    });
    expect(isEmpty(db)).toBe(true);
  });

  it("refuses to run until botUsers is enabled", async () => {
    const { auth, db } = createMemoryAuth();

    await expect(
      botApi(auth).resolveTelegramUser({ body: { user: from } })
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "BOT_USERS_DISABLED" },
    });
    expect(isEmpty(db)).toBe(true);
  });

  it("has no HTTP route", async () => {
    const { auth, client, db } = createMemoryAuth({ botUsers });
    const { path, options } = botApi(auth).resolveTelegramUser;

    // No path: Better Auth's router skips it. SERVER_ONLY: it would still
    // skip it if someone added one.
    expect(path).toBeUndefined();
    expect(options.metadata.SERVER_ONLY).toBe(true);
    const attempts = await Promise.all(
      [
        "",
        "/",
        "/undefined",
        "/resolveTelegramUser",
        "/resolve-telegram-user",
        "/telegram/resolve",
      ].map((route) => client.post(route, { user: from }))
    );
    expect(attempts.map((response) => response.status)).toEqual(
      attempts.map(() => 404)
    );
    expect(isEmpty(db)).toBe(true);
  });
});
