// @vitest-environment node
/**
 * Plugin-level contracts against a real Better Auth instance: startup
 * warnings, which routes exist per mode, what the public config endpoint
 * exposes, the rate limits, and the columns the plugin adds.
 */
import { afterEach, describe, expect, it, it as test, vi } from "vitest";
import {
  BOT_TOKEN,
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  signWidgetData,
} from "./testing/harness";

afterEach(() => {
  vi.useRealTimers();
});

describe("startup warnings", () => {
  /** Starts an app and returns what it logged through Better Auth's logger. */
  async function start(options: Parameters<typeof createMemoryAuth>[0]) {
    const logs: string[] = [];
    const app = createMemoryAuth(options, {
      logger: { log: (level, message) => logs.push(`${level}: ${message}`) },
    });
    await app.auth.$context;
    return { ...app, logs };
  }

  it("repairs a padded bot token and an @username, and says so", async () => {
    // A trailing newline from an env file would fail every signature check.
    const { client, logs } = await start({
      botToken: ` ${BOT_TOKEN}\n`,
      botUsername: "@test_bot",
    });

    const signIn = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );
    const config = await client.get("/telegram/config");

    expect(signIn.status).toBe(200);
    expect(config.json.botUsername).toBe("test_bot");
    expect(logs).toEqual([
      expect.stringMatching(/^warn: .*whitespace around botToken/u),
      expect.stringMatching(/^warn: .*botUsername "@test_bot"/u),
    ]);
  });

  const separateBot = {
    enabled: true,
    clientId: "987654321",
    clientSecret: "s",
  };

  it.each([
    [
      "every flow, with OIDC on its own bot",
      {
        botToken: "110201543:AAHdqTcv-H1vGWJxfSeofSAs0K5PALD_aw",
        miniApp: { enabled: true },
        oidc: { ...separateBot, requestPhone: true },
      },
    ],
    [
      "OIDC alone, without bot credentials",
      {
        botToken: undefined,
        botUsername: undefined,
        loginWidget: false,
        oidc: separateBot,
      },
    ],
  ])("stay silent for a correct setup: %s", async (_case, options) => {
    expect((await start(options)).logs).toEqual([]);
  });

  // Construction must not throw: build environments have no secrets.
  it.each([
    [
      "missing Login Widget credentials",
      { botToken: undefined, botUsername: undefined },
      ["botToken is required", "botUsername is required"],
    ],
    [
      "missing OIDC credentials",
      { botToken: undefined, loginWidget: false, oidc: { enabled: true } },
      ["clientId is required", "clientSecret is required"],
    ],
    [
      "unsigned Mini App data",
      { miniApp: { enabled: true, validateInitData: false } },
      ["anyone can sign in as any Telegram user"],
    ],
    [
      "OIDC taking the Login Widget's bot by default",
      { oidc: { enabled: true, clientSecret: "s" } },
      ["permanently disables its legacy Login Widget"],
    ],
    [
      "OIDC given the Login Widget bot's id",
      { oidc: { ...separateBot, clientId: "123456789" } },
      ["permanently disables its legacy Login Widget"],
    ],
    [
      "a requested phone number with no column to store it",
      { loginWidget: false, oidc: { ...separateBot, requestPhone: true } },
      ["requestPhone"],
    ],
  ])("report %s", async (_case, options, problems) => {
    expect((await start(options)).logs).toEqual(
      problems.map((problem) => expect.stringContaining(problem))
    );
  });
});

describe("routes per mode", () => {
  it("registers no Login Widget routes when loginWidget is false", async () => {
    const { client } = createMemoryAuth({
      loginWidget: false,
      miniApp: { enabled: true },
    });
    const widgetData = await signWidgetData({ id: 42 });

    const signIn = await client.post("/telegram/signin", widgetData);
    const link = await client.post("/telegram/link", widgetData);
    const unlink = await client.post("/telegram/unlink", {});
    const miniApp = await client.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: 42 }),
    });
    const config = await client.get("/telegram/config");

    expect([signIn.status, link.status, unlink.status]).toEqual([
      404, 404, 404,
    ]);
    expect(miniApp.status).toBe(200);
    expect(config.json.loginWidgetEnabled).toBe(false);
  });

  it("registers no Mini App routes unless miniApp.enabled", async () => {
    const { client } = createMemoryAuth();
    const initData = await signInitData({ id: 42 });

    const signIn = await client.post("/telegram/miniapp/signin", { initData });
    const validate = await client.post("/telegram/miniapp/validate", {
      initData,
    });

    expect([signIn.status, validate.status]).toEqual([404, 404]);
  });
});

test("GET /telegram/config exposes the five public fields and nothing else", async () => {
  const { client } = createMemoryAuth({
    miniApp: { enabled: true },
    oidc: { enabled: true, clientId: "987654321", clientSecret: "secret" },
  });

  const response = await client.get("/telegram/config");

  expect(response.json).toEqual({
    botUsername: "test_bot",
    loginWidgetEnabled: true,
    miniAppEnabled: true,
    oidcEnabled: true,
    testMode: false,
  });
});

test("limits each route to its documented number of requests per minute", async () => {
  const limits = {
    "/telegram/signin": 10,
    "/telegram/link": 5,
    "/telegram/unlink": 5,
    "/telegram/miniapp/signin": 10,
    "/telegram/miniapp/validate": 20,
  };
  const start = 1_761_730_000_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  const { client } = createMemoryAuth(
    { miniApp: { enabled: true } },
    { rateLimit: { enabled: true } }
  );
  /** Requests answered before the first 429. */
  const allowedAt = async (path: string, time: number) => {
    vi.setSystemTime(time);
    let allowed = 0;
    // biome-ignore lint/performance/noAwaitInLoops: the limiter counts requests in order
    while (allowed < 30 && (await client.post(path, {})).status !== 429) {
      allowed += 1;
    }
    return allowed;
  };

  for (const [path, max] of Object.entries(limits)) {
    // biome-ignore lint/performance/noAwaitInLoops: the clock is shared
    expect([path, await allowedAt(path, start)]).toEqual([path, max]);
    expect([path, await allowedAt(path, start + 59_000)]).toEqual([path, 0]);
    expect([path, await allowedAt(path, start + 61_000)]).toEqual([path, max]);
  }
});

describe("schema created by Better Auth's migrations", () => {
  it("indexes user.telegramId, which every sign-in looks up", async () => {
    const { sqlite } = await createSqliteAuth();

    const indexed = sqlite
      .prepare(
        `select info.name from pragma_index_list('user') list, pragma_index_info(list.name) info`
      )
      .all()
      .map((column) => column.name);

    expect(indexed).toContain("telegramId");
  });

  it("adds no Telegram columns in OIDC-only mode, and OIDC sign-in still works there", async () => {
    const telegramMock = await mockTelegramOIDC();
    try {
      const { client, rows } = await createSqliteAuth({
        loginWidget: false,
        oidc: { enabled: true, clientSecret: telegramMock.clientSecret },
      });

      const { location } = await signInWithTelegramOIDC(client, telegramMock);

      expect(location).toBe("/dashboard");
      const columns = [...rows("user"), ...rows("account")].flatMap(
        Object.keys
      );
      expect(columns).toContain("accountId");
      expect(columns.filter((name) => name.startsWith("telegram"))).toEqual([]);
    } finally {
      telegramMock.restore();
    }
  });
});

test("refuses a client writing its own Telegram identity", async () => {
  // Otherwise a user could claim a victim's telegramId.
  const { client, db } = createMemoryAuth(
    {},
    { emailAndPassword: { enabled: true } }
  );
  await client.post("/sign-up/email", {
    email: "ann@example.com",
    password: "correct-horse-battery",
    name: "Ann",
  });
  const before = structuredClone(db.user);

  const responses = await Promise.all(
    [
      { telegramId: "42" },
      { telegramUsername: "victim" },
      { telegramPhoneNumber: "48572068680" },
    ].map((identity) => client.post("/update-user", identity))
  );

  expect(responses.map(({ status, json }) => [status, json.code])).toEqual(
    new Array(3).fill([400, "FIELD_NOT_ALLOWED"])
  );
  expect(db.user).toEqual(before);
});
