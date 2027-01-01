// @vitest-environment node
/**
 * Telegram OIDC against a real Better Auth instance and a fake
 * oauth.telegram.org (see src/testing/harness.ts).
 */
import { betterAuth } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { deleteSessionCookie } from "better-auth/cookies";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  it as test,
} from "vitest";
import type { TelegramOIDCMock } from "./testing/harness";
import {
  baseOptions,
  createClient,
  createMemoryAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  telegramClaims,
} from "./testing/harness";

let telegramMock: TelegramOIDCMock;

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(() => {
  telegramMock.restore();
});

const oidc = (extra = {}) => ({
  oidc: { enabled: true, clientSecret: telegramMock.clientSecret, ...extra },
});

// Serves the session from a cookie, which a stale user would be stuck in.
const cookieCache = {
  session: { cookieCache: { enabled: true, maxAge: 300 } },
};

describe("the Telegram identity of an OIDC user", () => {
  it("is stored with the user and carried by the first session", async () => {
    const { client, db } = createMemoryAuth(oidc(), cookieCache);
    const identity = {
      telegramId: "8306595751",
      telegramUsername: "ann",
      telegramPhoneNumber: "48572068680",
    };

    const { callback } = await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ phone_number: "48572068680" })
    );
    const session = await client.get("/get-session");

    expect(db.user[0]).toMatchObject(identity);
    expect(session.json.user).toMatchObject(identity);
    // The reissued session replaces the cookies queued before it.
    const cookies = callback.headers
      .getSetCookie()
      .filter((cookie) => /session_(?:data|token)=/u.test(cookie));
    expect(cookies).toHaveLength(2);
  });

  // A stale username could be shown or trusted as the user's handle after
  // someone else takes it.
  it("follows a changed and then a removed username", async () => {
    const { client, db } = createMemoryAuth(oidc(), cookieCache);
    await signInWithTelegramOIDC(client, telegramMock);

    client.clearCookies();
    await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ preferred_username: "ann_renamed" })
    );
    const session = await client.get("/get-session");

    expect(session.json.user.telegramUsername).toBe("ann_renamed");
    expect(db.user[0]!.telegramUsername).toBe("ann_renamed");

    client.clearCookies();
    await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ preferred_username: undefined })
    );

    expect(db.user[0]!.telegramUsername).toBeNull();
    expect(db.account[0]!.telegramUsername).toBeNull();
  });

  it("keeps what a later token says nothing about", async () => {
    const { client, db } = createMemoryAuth(oidc());
    await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ phone_number: "48572068680" })
    );

    // `phone_number` only comes with the `phone` scope and the user's consent
    // in a separate Telegram dialog: its absence is not a removed number.
    client.clearCookies();
    await signInWithTelegramOIDC(client, telegramMock);

    expect(db.user[0]!.telegramPhoneNumber).toBe("48572068680");

    // `openid` only (or an EdDSA / ES256K bot): no profile claims at all.
    client.clearCookies();
    await signInWithTelegramOIDC(client, telegramMock, {
      sub: "12224742808376279442",
    });

    const identity = { telegramId: "8306595751", telegramUsername: "ann" };
    expect(db.user[0]).toMatchObject(identity);
    expect(db.account[0]).toMatchObject(identity);
  });

  it("lets the Mini App sign in to the user OIDC created", async () => {
    const { client, db } = createMemoryAuth({
      ...oidc(),
      miniApp: { enabled: true },
    });
    await signInWithTelegramOIDC(client, telegramMock);
    const userId = db.user[0]!.id;
    client.clearCookies();

    const response = await client.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: 8_306_595_751 }),
    });

    expect(response.status).toBe(200);
    expect(response.json.user.id).toBe(userId);
    expect(db.user).toHaveLength(1);
    expect(
      db.account.map((account) => [account.providerId, account.accountId])
    ).toEqual([
      ["telegram-oidc", "12224742808376279442"],
      ["telegram", "8306595751"],
    ]);
  });

  // No database: the cookie is the session, there is nothing to refresh from.
  it("carries the Telegram identity in stateless mode", async () => {
    const auth = betterAuth(baseOptions(oidc(), {}));
    const client = createClient(auth);

    await signInWithTelegramOIDC(client, telegramMock);
    const session = await client.get("/get-session");

    expect(session.json.user.telegramId).toBe("8306595751");
  });

  it("answers a client-submitted ID token with the Telegram identity", async () => {
    const { client } = createMemoryAuth(oidc(), cookieCache);
    const token = await telegramMock.sign({
      ...telegramClaims(),
      nonce: "n-1",
    });

    const response = await client.post("/sign-in/social", {
      provider: "telegram-oidc",
      idToken: { token, nonce: "n-1" },
    });
    const session = await client.get("/get-session");

    expect(response.json.user.telegramId).toBe("8306595751");
    expect(session.json.user.telegramId).toBe("8306595751");
  });

  // An app's after hook may end the session it was just given.
  it("does not bring back a session cookie an earlier hook removed", async () => {
    const { client } = createMemoryAuth(oidc(), {
      ...cookieCache,
      hooks: {
        after: createAuthMiddleware((ctx) => {
          if (ctx.path.startsWith("/callback/") && ctx.context.newSession) {
            deleteSessionCookie(ctx);
          }
          return Promise.resolve();
        }),
      },
    });

    const { callback } = await signInWithTelegramOIDC(client, telegramMock);

    expect(callback.headers.get("location")).toBe("/dashboard");
    expect(client.hasSession()).toBe(false);
    expect((await client.get("/get-session")).json).toBeNull();
  });
});

describe("ID token sign-in", () => {
  it("requires the nonce the token was issued with", async () => {
    const { client, db } = createMemoryAuth(oidc());
    const token = await telegramMock.sign({
      ...telegramClaims(),
      nonce: "n-1",
    });

    const response = await client.post("/sign-in/social", {
      provider: "telegram-oidc",
      idToken: { token },
    });

    expect(response.status).toBe(401);
    expect(response.json.code).toBe("INVALID_TOKEN");
    expect([db.user.length, db.account.length, db.session.length]).toEqual([
      0, 0, 0,
    ]);
    expect(client.hasSession()).toBe(false);
  });

  it("can be turned off", async () => {
    const { client, db } = createMemoryAuth(
      oidc({ disableIdTokenSignIn: true })
    );
    const token = await telegramMock.sign({
      ...telegramClaims(),
      nonce: "n-1",
    });

    const response = await client.post("/sign-in/social", {
      provider: "telegram-oidc",
      idToken: { token, nonce: "n-1" },
    });

    expect(response.status).toBe(404);
    expect(response.json.code).toBe("ID_TOKEN_NOT_SUPPORTED");
    expect(db.user).toHaveLength(0);
  });
});

test("oidc.disableSignUp refuses an unknown Telegram user", async () => {
  const { client, db } = createMemoryAuth(oidc({ disableSignUp: true }));

  const { location } = await signInWithTelegramOIDC(client, telegramMock);

  expect(location).toContain("error=signup_disabled");
  expect(db.user).toHaveLength(0);
  expect(client.hasSession()).toBe(false);
});
