// @vitest-environment node
import { afterEach, describe, expect, it, it as test, vi } from "vitest";
import type { TestClient } from "./testing/harness";
import {
  createMemoryAuth,
  createSqliteAuth,
  mockTelegramOIDC,
  signInWithTelegramOIDC,
  signWidgetData,
} from "./testing/harness";

async function signUp(client: TestClient) {
  const response = await client.post("/sign-up/email", {
    email: "ann@example.com",
    password: "correct-horse-battery",
    name: "Ann",
  });
  if (response.status !== 200) {
    throw new Error(`sign-up failed: ${response.status} ${response.text}`);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("database hook vetoes", () => {
  it.each(["user", "account"])(
    "refuses a sign-up and leaves nothing behind when its %s is vetoed",
    async (model) => {
      const { client, rows } = await createSqliteAuth(
        {},
        {
          databaseHooks: { [model]: { create: { before: async () => false } } },
        }
      );

      const response = await client.post(
        "/telegram/signin",
        await signWidgetData({ id: 42 })
      );

      expect(response.status).toBe(403);
      expect(response.json.code).toBe(
        `${model.toUpperCase()}_CREATION_REJECTED`
      );
      expect(client.hasSession()).toBe(false);
      expect(rows("user")).toHaveLength(0);
      expect(rows("account")).toHaveLength(0);
    }
  );

  it("does not claim an explicit link succeeded when account creation was vetoed", async () => {
    const { client, db } = createMemoryAuth(
      {},
      {
        emailAndPassword: { enabled: true },
        databaseHooks: {
          account: {
            create: {
              before: async (account) =>
                account.providerId === "telegram" ? false : undefined,
            },
          },
        },
      }
    );
    await signUp(client);

    const response = await client.post(
      "/telegram/link",
      await signWidgetData({ id: 42 })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("ACCOUNT_CREATION_REJECTED");
    expect(db.account.map((account) => account.providerId)).toEqual([
      "credential",
    ]);
    expect(db.user[0]!.telegramId ?? null).toBeNull();
  });

  it("does not claim an unlink succeeded when account deletion was vetoed", async () => {
    const { client, db } = createMemoryAuth(
      {},
      {
        emailAndPassword: { enabled: true },
        databaseHooks: { account: { delete: { before: async () => false } } },
      }
    );
    await signUp(client);
    await client.post("/telegram/link", await signWidgetData({ id: 42 }));

    const response = await client.post("/telegram/unlink", {});

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("ACCOUNT_UNLINK_REJECTED");
    expect(
      db.account.some((account) => account.providerId === "telegram")
    ).toBe(true);
    expect(db.user[0]!.telegramId).toBe("42");
  });

  it("refuses an implicit link when the app vetoes its Telegram account", async () => {
    const oidc = await mockTelegramOIDC();
    try {
      const { client, db } = createMemoryAuth(
        { oidc: { enabled: true, clientSecret: oidc.clientSecret } },
        {
          databaseHooks: {
            account: {
              create: {
                before: async (account) =>
                  account.providerId === "telegram" ? false : undefined,
              },
            },
          },
        }
      );
      await signInWithTelegramOIDC(client, oidc);
      client.clearCookies();
      const sessionsBefore = db.session.length;

      const response = await client.post(
        "/telegram/signin",
        await signWidgetData({ id: 8_306_595_751 })
      );

      expect(response.status).toBe(403);
      expect(response.json.code).toBe("ACCOUNT_CREATION_REJECTED");
      expect(client.hasSession()).toBe(false);
      expect(db.account.map((account) => account.providerId)).toEqual([
        "telegram-oidc",
      ]);
      expect(db.session).toHaveLength(sessionsBefore);
    } finally {
      oidc.restore();
    }
  });

  it("does not treat a stale telegramId as sign-in proof when a user update was vetoed", async () => {
    const beforeUpdate = vi.fn(
      async (): Promise<false | undefined> => undefined
    );
    const { client, db } = createMemoryAuth(
      {},
      {
        emailAndPassword: { enabled: true },
        databaseHooks: {
          user: {
            update: {
              before: beforeUpdate,
            },
          },
        },
      }
    );
    await signUp(client);
    await client.post("/telegram/link", await signWidgetData({ id: 42 }));
    const oldUser = db.user[0]!.id;
    beforeUpdate.mockResolvedValue(false);

    const unlink = await client.post("/unlink-account", {
      accountId: db.account.find(
        (account) => account.providerId === "telegram"
      )!.id,
    });
    client.clearCookies();
    const login = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: 42 })
    );

    expect(unlink.status).toBe(403);
    expect(unlink.json.code).toBe("IDENTITY_UPDATE_REJECTED");
    expect(db.user[0]!.telegramId).toBe("42");
    expect(
      db.account.filter(
        (account) =>
          account.userId === oldUser && account.providerId === "telegram"
      )
    ).toHaveLength(0);
    expect(login.status).toBe(200);
    expect(login.json.user.id).not.toBe(oldUser);
  });

  it("rolls back an explicit link if its identity update was vetoed", async () => {
    const { client, rows } = await createSqliteAuth(
      {},
      {
        emailAndPassword: { enabled: true },
        databaseHooks: { user: { update: { before: async () => false } } },
      }
    );
    await signUp(client);

    const response = await client.post(
      "/telegram/link",
      await signWidgetData({ id: 42 })
    );

    expect(response.status).toBe(403);
    expect(response.json.code).toBe("IDENTITY_UPDATE_REJECTED");
    expect(rows("account").map((account) => account.providerId)).toEqual([
      "credential",
    ]);
    expect(rows("user")[0]!.telegramId).toBeNull();
  });
});

test("links only one of two Telegram accounts submitted for a user at the same time", async () => {
  // The first link is held just before its account is written until the second
  // request has a verified signature. Nothing after that leaves the microtask
  // queue, so by the next event loop turn the second link waits for the first
  // one, or, without that lock, has already passed its checks too.
  let release!: () => void;
  const secondLinkArrived = new Promise<void>((resolve) => {
    release = resolve;
  });
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  let verifiedLinks = 0;
  vi.spyOn(crypto.subtle, "verify").mockImplementation(
    async (...args: Parameters<typeof verify>) => {
      const valid = await verify(...args);
      // Better Auth checks its signed session cookie with the same function.
      if (new TextDecoder().decode(args[3]).includes("auth_date=")) {
        verifiedLinks += 1;
      }
      if (verifiedLinks === 2) {
        setImmediate(release);
      }
      return valid;
    }
  );
  const { client, db } = createMemoryAuth(
    {},
    {
      emailAndPassword: { enabled: true },
      databaseHooks: {
        account: {
          create: {
            before: async (account) => {
              if (account.providerId === "telegram") {
                await secondLinkArrived;
              }
            },
          },
        },
      },
    }
  );
  await signUp(client);
  const payloads = [
    await signWidgetData({ id: 42 }),
    await signWidgetData({ id: 43 }),
  ];

  const responses = await Promise.all(
    payloads.map((body) => client.post("/telegram/link", body))
  );

  const refused = responses.filter((response) => response.status !== 200);
  expect(refused.map(({ status, json }) => [status, json.code])).toEqual([
    [409, "DIFFERENT_TELEGRAM_ACCOUNT_LINKED"],
  ]);
  const accounts = db.account.filter(
    (account) => account.providerId === "telegram"
  );
  expect(accounts).toHaveLength(1);
  expect(db.user[0]!.telegramId).toBe(accounts[0]!.accountId);
});
