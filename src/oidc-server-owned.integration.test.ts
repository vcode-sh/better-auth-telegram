// @vitest-environment node
/**
 * The two recipes in docs/server-owned-fields.md, without a database. Their
 * code is type-checked in test-d/server-owned*.ts.
 */
import { defineRequestState } from "@better-auth/core/context";
import { betterAuth } from "better-auth";
import { decodeJwt } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthOptions, TelegramOIDCMock } from "./testing/harness";
import {
  baseOptions,
  createClient,
  mockTelegramOIDC,
  signInWithTelegramOIDC,
  telegramClaims,
} from "./testing/harness";

let telegramMock: TelegramOIDCMock;
beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});
afterEach(() => telegramMock.restore());

interface Member {
  role: string;
  user_id: number;
}

const fields = {
  user_id: { type: "number", required: false, input: false, returned: true },
  role: { type: "string", required: false, input: false, returned: true },
} as const;

/** The application's member table, keyed by Telegram user id. */
function memberLookup() {
  const members = new Map<string, Member>([
    ["8306595751", { user_id: 42, role: "member" }],
  ]);
  const verifiedMember = defineRequestState<Member | null>(() => null);
  const validateUserInfo: NonNullable<AuthOptions["user"]>["validateUserInfo"] =
    async ({ source }) => {
      const telegramId = source.oauth?.profile?.id;
      if (
        source.oauth?.providerId !== "telegram-oidc" ||
        typeof telegramId !== "string"
      ) {
        return { error: "telegram_required" };
      }
      const member = members.get(telegramId);
      if (!member) {
        return { error: "not_a_member" };
      }
      await verifiedMember.set(member);
    };
  const create = {
    async before() {
      const member = await verifiedMember.get();
      return member ? { data: { ...member } } : false;
    },
  };
  return { members, validateUserInfo, create };
}

const cookieCache = {
  enabled: true,
  strategy: "jwt",
  maxAge: 300,
  refreshCache: false,
} as const;

/** The mapper claims a role it must not be able to set. */
const authWith = (options: Partial<AuthOptions>) =>
  betterAuth(
    baseOptions(
      {
        loginWidget: false,
        oidc: {
          enabled: true,
          clientSecret: telegramMock.clientSecret,
          updateUserInfoOnSignIn: true,
          mapOIDCProfileToUser: () => ({ role: "admin", user_id: 999 }),
        },
      },
      options
    )
  );

function sessionCookies(headers: Headers) {
  const cookies = headers.getSetCookie().map((cookie) => cookie.split(";")[0]!);
  const jwt = cookies
    .find((cookie) => cookie.startsWith("better-auth.session_data="))!
    .replace("better-auth.session_data=", "");
  return {
    header: cookies.join("; "),
    payload: decodeJwt(decodeURIComponent(jwt)),
  };
}

describe("user fields set when the user is created", () => {
  const recipe = () => {
    const { members, validateUserInfo, create } = memberLookup();
    const options = {
      user: { additionalFields: fields, validateUserInfo },
      session: { expiresIn: 300, cookieCache },
      databaseHooks: { user: { create } },
    } satisfies Partial<AuthOptions>;
    return { members, options };
  };

  it("travel in the JWT to other instances, and neither the client nor the mapper can change them", async () => {
    const { options } = recipe();
    const client = createClient(authWith(options));
    const member = { user_id: 42, role: "member" };

    const { callback } = await signInWithTelegramOIDC(client, telegramMock);
    const { header, payload } = sessionCookies(callback.headers);
    const otherInstance = await createClient(authWith(options)).request(
      "/get-session",
      { headers: { cookie: header } }
    );
    const edit = await client.post("/update-user", { role: "admin" });
    await signInWithTelegramOIDC(client, telegramMock);
    const returning = await client.get("/get-session");

    expect(payload.user).toMatchObject(member);
    expect(otherInstance.json.user).toMatchObject(member);
    expect(edit.status).toBe(400);
    expect(edit.json.code).toBe("FIELD_NOT_ALLOWED");
    expect(returning.json.user).toMatchObject(member);
  });

  it("are not given to unknown users or removed members, who get no session", async () => {
    const { members, options } = recipe();
    const auth = authWith(options);
    const stranger = createClient(auth);
    const member = createClient(auth);

    const unknown = await signInWithTelegramOIDC(
      stranger,
      telegramMock,
      telegramClaims({ sub: "another-subject", id: "456" })
    );
    const accepted = await signInWithTelegramOIDC(member, telegramMock);
    member.clearCookies();
    members.clear();
    const removed = await signInWithTelegramOIDC(member, telegramMock);

    expect(accepted.location).toBe("/dashboard");
    expect(unknown.location).toContain("error=not_a_member");
    expect(removed.location).toContain("error=not_a_member");
    expect(stranger.hasSession()).toBe(false);
    expect(member.hasSession()).toBe(false);
  });
});

describe("session fields set at every sign-in", () => {
  it("follow the application's lookup in the session and its JWT, and the client cannot change them", async () => {
    const { members, validateUserInfo, create } = memberLookup();
    const client = createClient(
      authWith({
        user: { validateUserInfo },
        session: { expiresIn: 300, cookieCache, additionalFields: fields },
        databaseHooks: { session: { create } },
      })
    );
    await signInWithTelegramOIDC(client, telegramMock);
    const first = await client.get("/get-session");
    members.set("8306595751", { user_id: 42, role: "editor" });

    const { callback } = await signInWithTelegramOIDC(client, telegramMock);
    const edit = await client.post("/update-session", { role: "admin" });
    const second = await client.get("/get-session");

    expect(first.json.session).toMatchObject({ user_id: 42, role: "member" });
    expect(second.json.user.id).toBe(first.json.user.id);
    const editor = { user_id: 42, role: "editor" };
    expect(sessionCookies(callback.headers).payload.session).toMatchObject(
      editor
    );
    expect(edit.status).toBe(400);
    expect(edit.json.code).toBe("FIELD_NOT_ALLOWED");
    expect(second.json.session).toMatchObject(editor);
  });
});
