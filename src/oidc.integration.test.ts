// @vitest-environment node
/**
 * Signing in through the redirect flow: which user, account and session come
 * out of it. The authorization request and the ID token checks are in
 * oidc-protocol.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TelegramOIDCMock } from "./testing/harness";
import {
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInWithTelegramOIDC,
  telegramClaims,
} from "./testing/harness";

let telegramMock: TelegramOIDCMock;

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(() => {
  telegramMock.restore();
  vi.useRealTimers();
});

const oidc = () => ({
  oidc: { enabled: true, clientSecret: telegramMock.clientSecret },
});

describe("Telegram OIDC sign-in", () => {
  it("creates a user, an account keyed by sub, and a session", async () => {
    const { client, db } = createMemoryAuth({ loginWidget: false, ...oidc() });

    const { location } = await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ name: "Annie" })
    );
    const session = await client.get("/get-session");

    expect(location).toBe("/dashboard");
    expect(db.user).toHaveLength(1);
    expect(db.user[0]).toMatchObject({
      name: "Annie",
      image: "https://t.me/i/userpic/320/ann.jpg",
      emailVerified: false,
      email: "12224742808376279442@telegram-oidc.placeholder.invalid",
    });
    expect(db.account).toHaveLength(1);
    expect(db.account[0]).toMatchObject({
      providerId: "telegram-oidc",
      accountId: "12224742808376279442",
      userId: db.user[0]!.id,
    });
    expect(session.json.user.id).toBe(db.user[0]!.id);
  });

  it("reports Telegram token errors (sent as HTTP 200) as an invalid code", async () => {
    const { client, db } = createMemoryAuth({
      loginWidget: false,
      oidc: { enabled: true, clientSecret: "wrong-secret" },
    });

    const { location } = await signInWithTelegramOIDC(client, telegramMock);

    expect(location).toContain("error=invalid_code");
    expect(db.user).toHaveLength(0);
  });
});

// OIDC Core permits opaque ASCII subjects of up to 255 characters, while the
// local part of an email address holds 64 and fewer kinds of characters.
describe("the placeholder email made from a subject", () => {
  it.each([
    ["Telegram's numeric subject", "12224742808376279442"],
    ["a subject that is no email local part", "urn:telegram:user:42"],
    ["a subject that leaves no room for a suffix", "x".repeat(64)],
    ["a subject longer than a local part", "x".repeat(255)],
  ])("never decides who signs in, for %s", async (_case, sub) => {
    // The app trusts Telegram for email-based linking, so reusing the
    // unlinked user's placeholder would sign the newcomer in as them.
    const { client, db } = createMemoryAuth(
      { loginWidget: false, ...oidc() },
      {
        account: {
          accountLinking: {
            allowUnlinkingAll: true,
            trustedProviders: ["telegram-oidc"],
            requireLocalEmailVerified: false,
          },
        },
      }
    );
    const signIn = async () => {
      client.clearCookies();
      await signInWithTelegramOIDC(
        client,
        telegramMock,
        telegramClaims({ sub })
      );
      return (await client.get("/get-session")).json.user;
    };

    const first = await signIn();
    const returning = await signIn();
    await client.post("/unlink-account", { accountId: db.account[0]!.id });
    const afterUnlink = await signIn();

    expect(returning.id).toBe(first.id);
    expect(afterUnlink.id).not.toBe(first.id);
    expect(afterUnlink.email).not.toBe(first.email);
    for (const { email } of [first, afterUnlink]) {
      expect(email).toMatch(
        /^[\w.-]{1,64}@telegram-oidc\.placeholder\.invalid$/u
      );
    }
    expect(db.user).toHaveLength(2);
    expect(db.account).toHaveLength(1);
    expect(db.account[0]).toMatchObject({
      accountId: sub,
      userId: afterUnlink.id,
    });
  });
});

describe("Telegram's signing keys", () => {
  it("are kept through a JWKS outage, and fetched again after a failed first fetch", async () => {
    const { client, db } = createMemoryAuth({ loginWidget: false, ...oidc() });

    telegramMock.setJwksStatus(503);
    const down = await signInWithTelegramOIDC(client, telegramMock);
    telegramMock.setJwksStatus(200);
    const up = await signInWithTelegramOIDC(client, telegramMock);
    telegramMock.setJwksStatus(503);
    const cached = await signInWithTelegramOIDC(client, telegramMock);

    expect(down.location).toContain("error=unable_to_get_user_info");
    expect(up.location).toBe("/dashboard");
    expect(cached.location).toBe("/dashboard");
    expect(db.user).toHaveLength(1);
    // One failed request and one successful one.
    expect(telegramMock.jwksRequests).toBe(2);
  });

  it("are picked up after Telegram rotates them", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_761_730_000_000);
    const { client } = createMemoryAuth({ loginWidget: false, ...oidc() });
    await signInWithTelegramOIDC(client, telegramMock);
    await telegramMock.rotateKey();
    // jose refetches for an unknown key at most once per 30 s.
    vi.setSystemTime(1_761_730_031_000);

    const { location } = await signInWithTelegramOIDC(client, telegramMock);

    expect(location).toBe("/dashboard");
  });
});

describe("an app hook that vetoes storing the Telegram identity", () => {
  it("stops a returning sign-in when it vetoes the account update", async () => {
    const { client, db } = createMemoryAuth(oidc(), {
      databaseHooks: {
        account: {
          update: {
            before: async (data: Record<string, unknown>) =>
              data.telegramUsername === "changed" ? false : undefined,
          },
        },
      },
    });
    await signInWithTelegramOIDC(client, telegramMock);
    client.clearCookies();

    const { location } = await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ preferred_username: "changed" })
    );

    expect(location).toContain("error=IDENTITY_UPDATE_REJECTED");
    expect(client.hasSession()).toBe(false);
    expect(db.session).toHaveLength(1);
  });

  it("rolls back a first sign-in on SQL when it vetoes the user update", async () => {
    const { client, rows } = await createSqliteAuth(oidc(), {
      databaseHooks: { user: { update: { before: async () => false } } },
    });

    const { location } = await signInWithTelegramOIDC(client, telegramMock);

    expect(location).toContain("error=IDENTITY_UPDATE_REJECTED");
    expect(rows("account")[0]!.telegramId).toBeNull();
    expect(rows("user")[0]!.telegramId).toBeNull();
    expect(rows("session")).toHaveLength(0);
    expect(client.hasSession()).toBe(false);
  });
});
