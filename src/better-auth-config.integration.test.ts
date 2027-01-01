// @vitest-environment node
/**
 * How the Telegram flows behave under Better Auth options and plugins an app
 * may combine them with: origin checks, account linking settings, the
 * session cookie cache, hidden fields and the admin plugin.
 */
import { admin } from "better-auth/plugins";
import { expect, it as test } from "vitest";
import {
  createClient,
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  signWidgetData,
} from "./testing/harness";

// An attacker page submitting the attacker's own fresh Telegram data would
// sign the victim's browser into the attacker's account.
test.each([
  ["/telegram/signin", () => signWidgetData({ id: 42 })],
  [
    "/telegram/miniapp/signin",
    async () => ({ initData: await signInitData({ id: 42 }) }),
  ],
] as const)(
  "%s refuses a browser request from another site (login CSRF)",
  async (path, body) => {
    const { client, db } = createMemoryAuth(
      { miniApp: { enabled: true } },
      // Better Auth turns its origin checks off under NODE_ENV=test.
      { advanced: { disableOriginCheck: false } }
    );

    const response = await client.request(path, {
      body: await body(),
      headers: {
        origin: "https://evil.example",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "cors",
      },
    });

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("INVALID_ORIGIN");
    expect(client.hasSession()).toBe(false);
    expect(db.user).toHaveLength(0);
  }
);

test.each([[{ enabled: false }], [{ disableImplicitLinking: true }]])(
  "accountLinking %o: a Mini App sign-in does not link itself to the OIDC user with that Telegram id",
  async (accountLinking) => {
    const oidc = await mockTelegramOIDC();
    try {
      const { client, db } = createMemoryAuth(
        {
          miniApp: { enabled: true },
          oidc: { enabled: true, clientSecret: oidc.clientSecret },
        },
        { account: { accountLinking } }
      );
      await signInWithTelegramOIDC(client, oidc);
      client.clearCookies();

      const response = await client.post("/telegram/miniapp/signin", {
        initData: await signInitData({ id: 8_306_595_751 }),
      });

      expect(response.status).toBe(401);
      expect(response.json.code).toBe("ACCOUNT_NOT_LINKED");
      expect(client.hasSession()).toBe(false);
      // Neither linked nor duplicated into a second user.
      expect(db.user).toHaveLength(1);
      expect(db.account.map((account) => account.providerId)).toEqual([
        "telegram-oidc",
      ]);
    } finally {
      oidc.restore();
    }
  }
);

test.each(["link", "unlink"] as const)(
  "refuses to %s using a revoked session's still-valid cookie cache",
  async (action) => {
    const { auth, client, rows } = await createSqliteAuth(
      {},
      {
        emailAndPassword: { enabled: true },
        session: { cookieCache: { enabled: true, maxAge: 300 } },
      }
    );
    const credentials = {
      email: "ann@example.com",
      password: "correct-horse-battery",
    };
    const signUp = await client.post("/sign-up/email", {
      ...credentials,
      name: "Ann",
    });
    if (action === "unlink") {
      await client.post("/telegram/link", await signWidgetData({ id: 42 }));
    }
    const accountsBefore = rows("account");
    expect(accountsBefore).toHaveLength(action === "unlink" ? 2 : 1);
    const otherDevice = createClient(auth);
    await otherDevice.post("/sign-in/email", credentials);
    await otherDevice.post("/revoke-session", { token: signUp.json.token });
    // Ordinary reads can still use the cache; changing logins must check storage.
    const staleSession = await client.get("/get-session");
    expect(staleSession.json.user.id).toBe(signUp.json.user.id);

    const change = await client.post(
      `/telegram/${action}`,
      action === "link" ? await signWidgetData({ id: 42 }) : {}
    );

    expect(change.status).toBe(401);
    expect(rows("account")).toEqual(accountsBefore);
  }
);

test("keeps fields marked returned: false out of the sign-in response", async () => {
  const secret = (defaultValue: string) =>
    ({
      type: "string",
      required: false,
      defaultValue,
      returned: false,
    }) as const;
  const { client, db } = createMemoryAuth(
    {},
    {
      user: { additionalFields: { secretNote: secret("s3cret") } },
      session: { additionalFields: { deviceSecret: secret("d3vice") } },
    }
  );

  const response = await client.post(
    "/telegram/signin",
    await signWidgetData({ id: 42 })
  );

  expect(db.user[0]!.secretNote).toBe("s3cret");
  expect(db.session[0]!.deviceSecret).toBe("d3vice");
  expect(response.json.user.telegramId).toBe("42");
  expect(response.json.session.userId).toBe(response.json.user.id);
  expect(response.text).not.toContain("s3cret");
  expect(response.text).not.toContain("d3vice");
});

test("keeps users banned by the admin plugin out", async () => {
  const { client, db } = createMemoryAuth({}, { plugins: [admin()] });
  await client.post("/telegram/signin", await signWidgetData({ id: 42 }));
  client.clearCookies();
  db.user[0]!.banned = true;

  const response = await client.post(
    "/telegram/signin",
    await signWidgetData({ id: 42 })
  );

  expect(response.status).toBe(403);
  expect(response.json.code).toBe("BANNED_USER");
  expect(client.hasSession()).toBe(false);
  expect(db.session).toHaveLength(1);
});
