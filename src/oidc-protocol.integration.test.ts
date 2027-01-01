// @vitest-environment node
/**
 * What the plugin sends to Telegram and which ID tokens it accepts back,
 * against a real Better Auth instance and a fake oauth.telegram.org.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AuthorizeOptions,
  TelegramOIDCMock,
  TestClient,
} from "./testing/harness";
import {
  BOT_ID,
  createMemoryAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  telegramClaims,
} from "./testing/harness";

const OTHER_BOT_ID = "987654321";

let telegramMock: TelegramOIDCMock;

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(() => {
  telegramMock.restore();
  vi.useRealTimers();
});

/** Replaces the default fake Telegram with one set up differently. */
async function replaceTelegram(
  options: Parameters<typeof mockTelegramOIDC>[0]
) {
  telegramMock.restore();
  telegramMock = await mockTelegramOIDC(options);
}

const oidc = (extra: Record<string, unknown> = {}) => ({
  oidc: { enabled: true, clientSecret: telegramMock.clientSecret, ...extra },
});

const submitIdToken = (client: TestClient, token: string, nonce: string) =>
  client.post("/sign-in/social", {
    provider: "telegram-oidc",
    idToken: { token, nonce },
  });

describe("the authorization request sent to Telegram", () => {
  async function authorizationURL(
    oidcOptions: Record<string, unknown> = {},
    body: Record<string, unknown> = {}
  ) {
    const { client } = createMemoryAuth({
      loginWidget: false,
      ...oidc(oidcOptions),
    });
    const start = await client.post("/sign-in/social", {
      provider: "telegram-oidc",
      callbackURL: "/dashboard",
      ...body,
    });
    return new URL(start.json.url);
  }

  it("is a code request with PKCE S256 and a nonce, and no legacy widget parameters (#12)", async () => {
    const url = await authorizationURL();

    expect(`${url.origin}${url.pathname}`).toBe(
      "https://oauth.telegram.org/auth"
    );
    expect([...url.searchParams.keys()].sort()).toEqual([
      "client_id",
      "code_challenge",
      "code_challenge_method",
      "nonce",
      "redirect_uri",
      "response_type",
      "scope",
      "state",
    ]);
    expect(url.searchParams.get("response_type")).toBe("code");
    // The default client id is the bot id, the part of the token before ":".
    expect(url.searchParams.get("client_id")).toBe("123456789");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/auth/callback/telegram-oidc"
    );
    expect(url.searchParams.get("scope")).toBe("openid profile");
  });

  it.each([
    [
      "what requestPhone and requestBotAccess need on top of the defaults",
      { requestPhone: true, requestBotAccess: true },
      { scopes: ["profile"] },
      ["openid", "phone", "profile", "telegram:bot_access"],
    ],
    [
      "configured and per-request scopes, without profile under disableDefaultScope",
      { disableDefaultScope: true, scopes: ["phone"] },
      { scopes: ["openid", "telegram:bot_access"] },
      ["openid", "phone", "telegram:bot_access"],
    ],
  ])("asks once for %s", async (_case, oidcOptions, body, expected) => {
    const url = await authorizationURL(oidcOptions, body);

    expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual(expected);
  });
});

describe("ID token checks", () => {
  // Each token names the Telegram id of an existing user, so accepting it
  // would sign the sender in as that user.
  it.each<[string, Record<string, unknown>, AuthorizeOptions]>([
    ["is signed with a key Telegram does not publish", {}, { forge: true }],
    ["carries another sign-in's nonce", {}, { nonce: "another-nonce" }],
    ["is missing from the token response", {}, { omitIdToken: true }],
    [
      "comes from another issuer",
      { iss: "https://oauth.telegram.org.evil.example" },
      {},
    ],
    // OpenID Connect Core 1.0 §3.1.3.7: "The ID Token MUST be rejected if
    // [...] it contains additional audiences not trusted by the Client."
    ["is also issued to another client", { aud: [BOT_ID, OTHER_BOT_ID] }, {}],
    ["has an empty subject", { sub: "" }, {}],
    ["has a numeric subject", { sub: 123 }, {}],
    ["has a null Telegram id", { id: null }, {}],
    ["has the Telegram id 0", { id: 0 }, {}],
    ["has a Telegram id too large to be exact", { id: 2 ** 53 }, {}],
    ["has a Telegram id with a leading zero", { id: "01" }, {}],
    ["has a Telegram id with trailing text", { id: "7 " }, {}],
  ])(
    "refuse a token that %s, before the app or the database sees it",
    async (_reason, claims, authorizeOptions) => {
      const mapper = vi.fn(() => ({}));
      const { client, db } = createMemoryAuth({
        loginWidget: false,
        miniApp: { enabled: true },
        ...oidc({ mapOIDCProfileToUser: mapper }),
      });
      await client.post("/telegram/miniapp/signin", {
        initData: await signInitData({ id: 8_306_595_751 }),
      });
      client.clearCookies();
      const { user, account, session } = structuredClone(db);

      const { location } = await signInWithTelegramOIDC(
        client,
        telegramMock,
        telegramClaims(claims),
        {},
        authorizeOptions
      );

      expect(location).toContain("error=unable_to_get_user_info");
      expect(client.hasSession()).toBe(false);
      expect(mapper).not.toHaveBeenCalled();
      expect(user).toHaveLength(1);
      expect(db).toMatchObject({ user, account, session });
    }
  );

  it("refuse a client-submitted token whose nonce does not match", async () => {
    const { client, db } = createMemoryAuth({ loginWidget: false, ...oidc() });
    const token = await telegramMock.sign(telegramClaims({ nonce: "a" }));

    const response = await submitIdToken(client, token, "b");

    expect(response.status).toBe(401);
    expect(response.json.code).toBe("INVALID_TOKEN");
    expect(db.user).toHaveLength(0);
    expect(client.hasSession()).toBe(false);
  });

  // Telegram's tokens expire 30 s after issue; 30 s of clock tolerance on top.
  it("accept a token 59 s after issue but not 61 s after", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_761_730_000_000);
    const { client } = createMemoryAuth({ loginWidget: false, ...oidc() });
    const token = await telegramMock.sign(telegramClaims({ nonce: "n" }));

    vi.setSystemTime(1_761_730_059_000);
    const inTime = await submitIdToken(client, token, "n");
    vi.setSystemTime(1_761_730_061_000);
    const tooLate = await submitIdToken(client, token, "n");

    expect(inTime.status).toBe(200);
    expect(tooLate.status).toBe(401);
  });

  // @BotFather offers EdDSA; ES384 stands for anything Telegram doesn't use,
  // even when the key set has a matching key.
  it.each([
    ["EdDSA", 200],
    ["ES384", 401],
  ])("answer a token signed with %s with %i", async (alg, status) => {
    await replaceTelegram({ alg: alg as "EdDSA" });
    const { client } = createMemoryAuth({ loginWidget: false, ...oidc() });
    const token = await telegramMock.sign(telegramClaims({ nonce: "n" }));

    const response = await submitIdToken(client, token, "n");

    expect(response.status).toBe(status);
  });
});

describe("a separate OIDC bot (oidc.clientId)", () => {
  beforeEach(() => replaceTelegram({ clientId: OTHER_BOT_ID }));

  it("authenticates to Telegram as that client, with HTTP Basic and not in the body", async () => {
    const { client } = createMemoryAuth(oidc({ clientId: OTHER_BOT_ID }));

    const { location } = await signInWithTelegramOIDC(client, telegramMock);

    expect(location).toBe("/dashboard");
    const [tokenRequest] = telegramMock.tokenRequests;
    expect(tokenRequest!.authorization).toBe(
      `Basic ${Buffer.from(`${OTHER_BOT_ID}:${telegramMock.clientSecret}`).toString("base64")}`
    );
    expect(tokenRequest!.body.has("client_secret")).toBe(false);
  });

  it("refuses an ID token issued to the Login Widget bot", async () => {
    const { client, db } = createMemoryAuth(oidc({ clientId: OTHER_BOT_ID }));

    const { location } = await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ aud: BOT_ID })
    );

    expect(location).toContain("error=unable_to_get_user_info");
    expect(db.user).toHaveLength(0);
  });
});

describe("the telegram-oidc provider", () => {
  it.each([
    [
      "clientSecret",
      { oidc: { enabled: true } },
      "OIDC_CLIENT_SECRET_REQUIRED",
    ],
    [
      "clientId",
      { botToken: "", oidc: { enabled: true, clientSecret: "secret" } },
      "OIDC_CLIENT_ID_REQUIRED",
    ],
  ])(
    "answers a sign-in without a configured %s with a coded error",
    async (_field, options, code) => {
      const { client } = createMemoryAuth({ loginWidget: false, ...options });

      const response = await client.post("/sign-in/social", {
        provider: "telegram-oidc",
        callbackURL: "/dashboard",
      });

      expect(response.status).toBe(500);
      expect(response.json.code).toBe(code);
    }
  );

  it("is added next to the app's other social providers", async () => {
    const { client } = createMemoryAuth(oidc(), {
      socialProviders: {
        github: { clientId: "github-client", clientSecret: "github-secret" },
      },
    });

    const github = await client.post("/sign-in/social", {
      provider: "github",
      callbackURL: "/dashboard",
    });

    expect(new URL(github.json.url).host).toBe("github.com");
  });

  it("does not exist unless oidc.enabled", async () => {
    const { client } = createMemoryAuth();

    const response = await client.post("/sign-in/social", {
      provider: "telegram-oidc",
      callbackURL: "/dashboard",
    });

    expect(response.status).toBe(404);
  });
});
