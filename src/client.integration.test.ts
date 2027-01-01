// @vitest-environment node
/**
 * The client plugin through Better Auth's real `createAuthClient`, talking to
 * a real server (`auth.handler`) instead of a mocked `$fetch`: catches wrong
 * paths, methods and body shapes, dropped fetchOptions, and a `useSession`
 * that does not follow the change.
 */
import { createAuthClient } from "better-auth/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { TELEGRAM_ERROR_CODES, telegramClient } from "./client";
import {
  BASE_URL,
  createMemoryAuth,
  signInitData,
  signWidgetData,
} from "./testing/harness";
import type { TelegramAuthData } from "./types";

/** Caller options every action must pass on; `probed()` finds the requests. */
const probe = { headers: { "x-probe": "1" } };

const widgetData = async (id: number) =>
  (await signWidgetData({ id })) as unknown as TelegramAuthData;

function setup() {
  const { auth, db } = createMemoryAuth(
    {
      miniApp: { enabled: true },
      oidc: {
        enabled: true,
        clientId: "987654321",
        clientSecret: "oidc-client-secret",
      },
    },
    { emailAndPassword: { enabled: true } }
  );
  const jar = new Map<string, string>();
  const requests: Request[] = [];

  const client = createAuthClient({
    baseURL: BASE_URL,
    plugins: [telegramClient()],
    fetchOptions: {
      customFetchImpl: async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("origin", BASE_URL);
        if (jar.size) {
          headers.set(
            "cookie",
            [...jar].map(([name, value]) => `${name}=${value}`).join("; ")
          );
        }
        const request = new Request(input, { ...init, headers });
        requests.push(request.clone());
        const response = await auth.handler(request);
        for (const cookie of response.headers.getSetCookie()) {
          const [pair] = cookie.split(";");
          const index = pair!.indexOf("=");
          jar.set(pair!.slice(0, index), pair!.slice(index + 1));
        }
        return response;
      },
    },
  });

  return { client, db, requests };
}

type Client = ReturnType<typeof setup>["client"];

const paths = (requests: Request[]) =>
  requests.map((request) =>
    new URL(request.url).pathname.replace("/api/auth", "")
  );
const probed = (requests: Request[]) =>
  paths(requests.filter((request) => request.headers.has("x-probe")));

/**
 * Mounts `useSession` as a component would. Outside a browser the store skips
 * its first fetch on mount, so load it explicitly.
 */
async function mountSession(client: Client) {
  onTestFinished(client.useSession.subscribe(() => undefined));
  await client.useSession.get().refetch();
  const telegramId = () =>
    client.useSession.get().data?.user.telegramId ?? null;
  /** Resolves when the store publishes such a state; no polling, no deadline. */
  const until = (matches: () => boolean) =>
    new Promise<void>((resolve) => {
      onTestFinished(
        client.useSession.subscribe(() => {
          if (matches()) {
            resolve();
          }
        })
      );
    });
  return {
    telegramId,
    until,
    shows: (id: string | null) => until(() => telegramId() === id),
  };
}

/** Mounts the session of a new email user. */
async function signUp(client: Client) {
  const session = await mountSession(client);
  const email = "ann@example.com";
  await client.signUp.email({
    email,
    password: "correct-horse-battery",
    name: "Ann",
  });
  // Sign-up refreshes the store itself, a moment later: a test that did not
  // wait would mistake that refresh for its own.
  await session.until(() => client.useSession.get().data?.user.email === email);
  return session;
}

const openedWith = (initData: string | undefined, hash = "") =>
  vi.stubGlobal("window", {
    Telegram: initData === undefined ? undefined : { WebApp: { initData } },
    location: { hash },
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("signing in", () => {
  it.each<[string, string, (client: Client) => Promise<unknown>]>([
    [
      "signInWithTelegram",
      "/telegram/signin",
      async (client) => client.signInWithTelegram(await widgetData(42), probe),
    ],
    [
      "signInWithMiniApp",
      "/telegram/miniapp/signin",
      async (client) =>
        client.signInWithMiniApp(await signInitData({ id: 42 }), probe),
    ],
    [
      "autoSignInFromMiniApp, preferring the SDK over the launch URL,",
      "/telegram/miniapp/signin",
      async (client) => {
        openedWith(
          await signInitData({ id: 42 }),
          `#tgWebAppData=${encodeURIComponent(await signInitData({ id: 99 }))}`
        );
        return client.autoSignInFromMiniApp(probe);
      },
    ],
    [
      "autoSignInFromMiniApp, from the launch URL before the SDK loads,",
      "/telegram/miniapp/signin",
      async (client) => {
        const initData = encodeURIComponent(await signInitData({ id: 42 }));
        openedWith(
          undefined,
          `#tgWebAppVersion=9.0&tgWebAppData=${initData}&tgWebAppPlatform=ios`
        );
        return client.autoSignInFromMiniApp(probe);
      },
    ],
  ])(
    "%s returns the user and updates the mounted session",
    async (_action, path, signIn) => {
      const { client, requests } = setup();
      const session = await mountSession(client);
      expect(session.telegramId()).toBeNull();

      const result = await signIn(client);

      expect(result).toMatchObject({
        data: { user: { telegramId: "42" } },
        error: null,
      });
      expect(probed(requests)).toEqual([path]);
      await session.shows("42");
    }
  );

  it("autoSignInFromMiniApp sends nothing when the SDK is loaded outside Telegram", async () => {
    const { client, requests } = setup();
    openedWith("");

    await expect(client.autoSignInFromMiniApp()).rejects.toThrow(
      "Not running in Telegram Mini App or initData not available"
    );
    expect(requests).toHaveLength(0);
  });

  it("signInWithTelegramOIDC forwards both callback URLs to the social-login protocol", async () => {
    const { client, requests } = setup();

    const { data } = await client.signInWithTelegramOIDC(
      { callbackURL: "/dashboard", errorCallbackURL: "/login" },
      probe
    );

    expect(probed(requests)).toEqual(["/sign-in/social"]);
    expect(await requests[0]!.json()).toEqual({
      provider: "telegram-oidc",
      callbackURL: "/dashboard",
      errorCallbackURL: "/login",
    });
    expect(data?.redirect).toBe(true);
    expect(data?.url).toMatch(/^https:\/\/oauth\.telegram\.org\/auth\?/u);
  });
});

describe("linking and reading", () => {
  it("linkTelegram and unlinkTelegram change the accounts and the mounted session", async () => {
    const { client, db, requests } = setup();
    const providers = () => db.account.map((account) => account.providerId);
    const session = await signUp(client);

    const link = await client.linkTelegram(await widgetData(42), probe);
    expect(link.data?.success).toBe(true);
    expect(providers()).toEqual(["credential", "telegram"]);
    await session.shows("42");

    const unlink = await client.unlinkTelegram(probe);
    expect(unlink.data?.success).toBe(true);
    expect(providers()).toEqual(["credential"]);
    await session.shows(null);
    expect(probed(requests)).toEqual(["/telegram/link", "/telegram/unlink"]);
  });

  // `authClient.telegram.*`: Better Auth derives the method from the body and
  // refreshes `useSession` only for the plugin's `atomListeners`.
  it("the generated routes change the mounted session, unlink included without a body", async () => {
    const { client, requests } = setup();
    const generated = (client as any).telegram;
    const session = await signUp(client);

    await generated.link(await widgetData(42));
    await session.shows("42");
    await generated.unlink();
    await session.shows(null);
    await generated.signin(await widgetData(43));
    await session.shows("43");
    await generated.miniapp.signin({ initData: await signInitData({ id: 7 }) });
    await session.shows("7");

    const unlink = requests.find((request) => request.url.endsWith("/unlink"));
    expect(unlink!.method).toBe("POST");
  });

  it("getTelegramConfig and validateMiniApp read without signing anyone in", async () => {
    const { client, db, requests } = setup();

    const config = await client.getTelegramConfig(probe);
    const validation = await client.validateMiniApp(
      await signInitData({ id: 7 }),
      probe
    );

    expect(config.data?.botUsername).toBe("test_bot");
    expect(validation.data).toMatchObject({
      valid: true,
      data: { user: { id: 7 } },
    });
    expect(probed(requests)).toEqual([
      "/telegram/config",
      "/telegram/miniapp/validate",
    ]);
    expect([db.user.length, db.session.length]).toEqual([0, 0]);
  });
});

describe("leaving the mounted session alone", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("disableSignal skips the refresh until the app asks for one", async () => {
    const { client, requests } = setup();
    const session = await mountSession(client);
    requests.length = 0;

    const response = await client.signInWithTelegram(await widgetData(42), {
      disableSignal: true,
    });
    // Better Auth may schedule a refresh after the action resolves.
    await vi.runOnlyPendingTimersAsync();

    expect(response.data?.user.telegramId).toBe("42");
    expect(paths(requests)).toEqual(["/telegram/signin"]);
    expect(session.telegramId()).toBeNull();
    await client.useSession.get().refetch();
    expect(session.telegramId()).toBe("42");
  });

  it("a rejected sign-in returns an exported error code and refreshes nothing", async () => {
    const { client, requests } = setup();
    await mountSession(client);
    requests.length = 0;

    const response = await client.signInWithTelegram({ id: 42 } as any);
    await vi.runOnlyPendingTimersAsync();

    expect(response.data).toBeNull();
    expect(response.error?.code).toBe(
      TELEGRAM_ERROR_CODES.INVALID_AUTH_DATA.code
    );
    expect(paths(requests)).toEqual(["/telegram/signin"]);
  });
});
