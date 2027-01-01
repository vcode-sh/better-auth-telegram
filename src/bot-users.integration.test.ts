import { describe, expect, it } from "vitest";
import type { createBotUserEndpoints } from "./bot-user-endpoints";
import {
  createClient,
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

function signal() {
  let fire!: () => void;
  const fired = new Promise<void>((resolve) => {
    fire = resolve;
  });
  return { fire, fired };
}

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
  });

  it("produces one user when /start races the first Mini App sign-in", async () => {
    const creating = signal();
    const miniAppVerified = signal();
    const release = signal();
    let held = false;
    const { auth, client, db } = createMemoryAuth(
      {
        botUsers,
        miniApp: {
          enabled: true,
          mapMiniAppDataToUser: ({ id }) => {
            if (id === from.id) {
              miniAppVerified.fire();
            }
            return {};
          },
        },
      },
      {
        databaseHooks: {
          user: {
            create: {
              async before() {
                if (!held) {
                  held = true;
                  creating.fire();
                  await release.fired;
                }
              },
            },
          },
        },
      }
    );

    // The bot has found no user and is held just before the insert.
    const resolving = botApi(auth).resolveTelegramUser({
      body: { user: from },
    });
    await creating.fired;
    const signingIn = client.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: from.id }),
    });
    await miniAppVerified.fired;
    // Someone else's whole sign-in, started later, completes meanwhile. So
    // would the racing one, if it did not wait for the bot.
    const unrelated = await createClient(auth).post(
      "/telegram/miniapp/signin",
      { initData: await signInitData({ id: 8 }) }
    );
    release.fire();
    const [resolved, signedIn] = await Promise.all([resolving, signingIn]);

    expect(unrelated.status).toBe(200);
    expect(signedIn.status).toBe(200);
    expect(signedIn.json.user.id).toBe(resolved.user.id);
    expect(db.user.map((user) => user.telegramId).sort()).toEqual(["7", "8"]);
    expect(db.account).toHaveLength(2);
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

  it("leaves out fields marked returned: false", async () => {
    const { auth, db } = createMemoryAuth(
      { botUsers },
      {
        user: {
          additionalFields: {
            secretNote: {
              type: "string",
              required: false,
              defaultValue: "s3cret",
              returned: false,
            },
          },
        },
      }
    );

    const { user } = await botApi(auth).resolveTelegramUser({
      body: { user: from },
    });

    expect(db.user[0]!.secretNote).toBe("s3cret");
    expect(user).not.toHaveProperty("secretNote");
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

  it.each([
    // Anonymous group admins all arrive as the same fake bot user in `from`
    // (https://core.telegram.org/bots/api#message): resolving it would put
    // everyone who posts that way into one account.
    ["a bot", { ...from, is_bot: true }],
    ["a chat id", { ...from, id: -100_123 }],
    ["a non-string username", { ...from, username: 42 }],
    ["a user without a first name", { id: 7 }],
    // Channel posts have no `from`.
    ["nothing", undefined],
  ])("refuses %s", async (_case, user) => {
    const { auth, db } = createMemoryAuth({ botUsers });

    await expect(
      botApi(auth).resolveTelegramUser({ body: { user } as never })
    ).rejects.toMatchObject({
      statusCode: 400,
      body: { code: "INVALID_BOT_USER" },
    });
    expect(db.user).toHaveLength(0);
  });

  it("refuses to run until botUsers is enabled", async () => {
    const { auth, db } = createMemoryAuth();

    await expect(
      botApi(auth).resolveTelegramUser({ body: { user: from } })
    ).rejects.toMatchObject({
      statusCode: 403,
      body: { code: "BOT_USERS_DISABLED" },
    });
    expect(db.user).toHaveLength(0);
  });

  it("is never routable over HTTP, because nothing in it is signed", () => {
    const { auth } = createMemoryAuth({ botUsers });
    const { path, options } = botApi(auth).resolveTelegramUser;

    // Better Auth's router skips an endpoint for either reason; the second
    // still holds if someone adds a path.
    expect(path).toBeUndefined();
    expect(options.metadata.SERVER_ONLY).toBe(true);
  });
});
