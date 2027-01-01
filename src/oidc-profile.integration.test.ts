// @vitest-environment node
/**
 * How Telegram's verified claims become user fields: names, the app's
 * mapOIDCProfileToUser, and oidc.updateUserInfoOnSignIn.
 */
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthOptions, TelegramOIDCMock } from "./testing/harness";
import {
  baseOptions,
  createClient,
  createMemoryAuth,
  mockTelegramOIDC,
  signInWithTelegramOIDC,
  telegramClaims,
} from "./testing/harness";
import type { TelegramOIDCOptions } from "./types";

let telegramMock: TelegramOIDCMock;

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(() => {
  telegramMock.restore();
});

const withOIDC = (extra: TelegramOIDCOptions = {}) => ({
  loginWidget: false,
  oidc: { enabled: true, clientSecret: telegramMock.clientSecret, ...extra },
});

describe("the name of a user whose token has no name claim", () => {
  it.each([
    [
      "the given and family name",
      { given_name: "Ann", family_name: "Example", preferred_username: "ann" },
      "Ann Example",
    ],
    ["the username", { preferred_username: "ann" }, "ann"],
    // All that bots signing with EdDSA get from Telegram.
    ["empty when only sub is known", {}, ""],
  ])("is %s", async (_case, claims, name) => {
    const { client } = createMemoryAuth(withOIDC());

    await signInWithTelegramOIDC(client, telegramMock, { sub: "1", ...claims });
    const session = await client.get("/get-session");

    expect(session.json.user.name).toBe(name);
  });
});

describe("mapOIDCProfileToUser", () => {
  it("gets the id and audience as strings, however Telegram encoded them", async () => {
    const { client, db } = createMemoryAuth(
      withOIDC({
        mapOIDCProfileToUser: (claims) => ({
          name: `${claims.id?.trim()} via ${claims.aud.trim()}`,
        }),
      })
    );

    await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ id: 8_306_595_751, aud: ["123456789"] })
    );

    expect(db.user[0]!.name).toBe("8306595751 via 123456789");
  });

  // The setup from #53: an async lookup, no database, the JWT cookie is the
  // session. The mapper's Promise was once spread as if it were the profile.
  it("may be async, and its fields reach a stateless JWT session", async () => {
    const client = createClient(
      betterAuth(
        baseOptions(
          withOIDC({
            mapOIDCProfileToUser: async (claims) => {
              await Promise.resolve();
              return { user_id: 42, telegram_id: claims.id, name: "App Ann" };
            },
          }),
          {
            user: {
              additionalFields: {
                user_id: { type: "number", required: true },
                telegram_id: { type: "string", required: false },
              },
            },
            session: {
              cookieCache: {
                enabled: true,
                maxAge: 300,
                strategy: "jwt",
                refreshCache: true,
              },
            },
          }
        )
      )
    );

    await signInWithTelegramOIDC(client, telegramMock);
    const session = await client.get("/get-session");

    expect(session.json.user).toMatchObject({
      user_id: 42,
      telegram_id: "8306595751",
      name: "App Ann",
    });
  });

  it("refuses the sign-in by throwing", async () => {
    const { client, db } = createMemoryAuth(
      withOIDC({
        mapOIDCProfileToUser: async () => {
          await Promise.resolve();
          throw new APIError("FORBIDDEN", { message: "USER_NOT_REGISTERED" });
        },
      })
    );

    const { callback } = await signInWithTelegramOIDC(client, telegramMock);

    expect(callback.status).toBe(403);
    expect(callback.json.message).toBe("USER_NOT_REGISTERED");
    expect(client.hasSession()).toBe(false);
    expect(db.user).toHaveLength(0);
  });

  // Telegram verifies no email, and Better Auth links implicitly on
  // emailVerified: the Telegram user would take over the existing account.
  it("cannot vouch for an email and take over the account that has it", async () => {
    const { auth, client, db } = createMemoryAuth(
      withOIDC({
        mapOIDCProfileToUser: () => ({
          email: "ann@example.com",
          emailVerified: true,
        }),
      }),
      { emailAndPassword: { enabled: true } }
    );
    await client.post("/sign-up/email", {
      email: "ann@example.com",
      password: "correct-horse-battery",
      name: "Ann",
    });
    db.user[0]!.emailVerified = true;
    const attacker = createClient(auth);

    const { location } = await signInWithTelegramOIDC(attacker, telegramMock);

    expect(location).toContain("error=account_not_linked");
    expect(attacker.hasSession()).toBe(false);
    expect(db.user).toHaveLength(1);
    expect(db.account.map((account) => account.providerId)).toEqual([
      "credential",
    ]);
  });
});

describe("oidc.updateUserInfoOnSignIn", () => {
  const nickname = { type: "string", required: false } as const;
  const cookieCache = { enabled: true, maxAge: 300 };

  /** Signs Ann up, renames her in Telegram, and signs her in again. */
  async function signInRenamed(
    oidcOptions: TelegramOIDCOptions,
    authOptions: Partial<AuthOptions> = {}
  ) {
    const { client, db } = createMemoryAuth(
      withOIDC({
        mapOIDCProfileToUser: (claims) => ({
          nickname: claims.preferred_username,
        }),
        ...oidcOptions,
      }),
      {
        user: { additionalFields: { nickname } },
        session: { cookieCache },
        ...authOptions,
      }
    );
    await signInWithTelegramOIDC(client, telegramMock);
    db.user[0]!.email = "ann@example.com";
    db.user[0]!.emailVerified = true;
    client.clearCookies();
    const { location } = await signInWithTelegramOIDC(
      client,
      telegramMock,
      telegramClaims({ name: "Ann Renamed", preferred_username: "ann_new" })
    );
    const session = await client.get("/get-session");
    return { location, sessionUser: session.json?.user, user: db.user[0]! };
  }

  it("is off by default: returning users keep the values they signed up with", async () => {
    const { user } = await signInRenamed({});

    expect(user).toMatchObject({ name: "Ann Example", nickname: "ann" });
  });

  it("writes the mapped profile onto returning users and their session", async () => {
    const { user, sessionUser } = await signInRenamed({
      updateUserInfoOnSignIn: true,
    });

    const renamed = { name: "Ann Renamed", nickname: "ann_new" };
    expect(user).toMatchObject(renamed);
    expect(sessionUser).toMatchObject(renamed);
  });

  // An app may let Telegram users add a real email. Better Auth's own
  // overrideUserInfoOnSignIn, which 3.0 betas accepted here, would put the
  // placeholder back.
  it("never changes the email or its verification", async () => {
    const { user } = await signInRenamed({
      updateUserInfoOnSignIn: true,
      mapOIDCProfileToUser: () => ({ email: "mapped@example.com" }),
      ...{ overrideUserInfoOnSignIn: true },
    });

    expect(user).toMatchObject({
      name: "Ann Renamed",
      email: "ann@example.com",
      emailVerified: true,
    });
  });

  const refuseLongNicknames = {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      validate: (value: unknown) =>
        String(value).length > 4
          ? { issues: [{ message: "too long" }] }
          : { value },
    },
  };
  it.each<[string, Partial<AuthOptions>]>([
    [
      "a database hook",
      { databaseHooks: { user: { update: { before: async () => false } } } },
    ],
    [
      "a field validator",
      {
        user: {
          additionalFields: {
            nickname: {
              ...nickname,
              validator: { input: refuseLongNicknames },
            },
          },
        },
      },
    ],
  ])(
    "signs in with the stored profile when %s refuses the update",
    async (_refusedBy, authOptions) => {
      const { location, user, sessionUser } = await signInRenamed(
        { updateUserInfoOnSignIn: true },
        authOptions
      );

      const stored = { name: "Ann Example", nickname: "ann" };
      expect(location).toBe("/dashboard");
      expect(user).toMatchObject(stored);
      expect(sessionUser).toMatchObject(stored);
    }
  );

  // Better Auth writes its own profile updates only after validateUserInfo
  // allowed the sign-in (link-account.mjs).
  it("leaves a user the app refuses to sign in untouched", async () => {
    const { location, user } = await signInRenamed(
      { updateUserInfoOnSignIn: true },
      {
        user: {
          additionalFields: { nickname },
          validateUserInfo: ({ source }) =>
            source.action === "sign-in" ? { error: "banned" } : undefined,
        },
      }
    );

    expect(location).toContain("error=banned");
    expect(user).toMatchObject({ name: "Ann Example", nickname: "ann" });
  });

  it("writes changed dates and objects, and skips equal ones", async () => {
    const before = vi.fn();
    let profile = { joinedAt: "2026-01-01T00:00:00.000Z", theme: "dark" };
    const { client } = createMemoryAuth(
      withOIDC({
        updateUserInfoOnSignIn: true,
        mapOIDCProfileToUser: () => ({
          joinedAt: new Date(profile.joinedAt),
          settings: { theme: profile.theme },
        }),
      }),
      {
        user: {
          additionalFields: {
            joinedAt: { type: "date", required: false },
            settings: { type: "json", required: false },
          },
        },
        databaseHooks: { user: { update: { before } } },
      }
    );
    await signInWithTelegramOIDC(client, telegramMock);

    await signInWithTelegramOIDC(client, telegramMock);
    expect(before).not.toHaveBeenCalled();

    profile = { joinedAt: "2026-02-01T00:00:00.000Z", theme: "light" };
    await signInWithTelegramOIDC(client, telegramMock);
    const session = await client.get("/get-session");
    expect(session.json.user).toMatchObject({
      joinedAt: "2026-02-01T00:00:00.000Z",
      settings: { theme: "light" },
    });
  });
});
