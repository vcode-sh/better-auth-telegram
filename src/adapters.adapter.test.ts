// @vitest-environment node
/**
 * Adapter lane (`npm run test:adapters`): what only a real database can prove,
 * plus one complete flow per adapter. Sign-in rules are tested on the memory
 * adapter and SQLite in the default suite.
 */
import { afterEach, beforeEach, describe, expect, it as test } from "vitest";
import type { AdapterAuth, AdapterLane } from "./testing/adapters";
import { adapterLanes, attach } from "./testing/adapters";
import type { TelegramOIDCMock, TestClient } from "./testing/harness";
import {
  createClient,
  mockTelegramOIDC,
  signInitData,
  signInWithTelegramOIDC,
  signWidgetData,
} from "./testing/harness";

const TELEGRAM_ID = 8_306_595_751;

let telegramMock: TelegramOIDCMock;
let opened: AdapterAuth[] = [];

beforeEach(async () => {
  telegramMock = await mockTelegramOIDC();
});

afterEach(async () => {
  telegramMock.restore();
  const closing = opened;
  opened = [];
  await Promise.all(closing.map((harness) => harness.close()));
});

async function open(
  lane: AdapterLane,
  authOptions: Parameters<AdapterLane["create"]>[1] = {}
) {
  const harness = await lane.create(
    {
      miniApp: { enabled: true },
      oidc: { enabled: true, clientSecret: telegramMock.clientSecret },
    },
    { emailAndPassword: { enabled: true }, ...authOptions }
  );
  opened.push(harness);
  return harness;
}

async function signUp(client: TestClient) {
  const response = await client.post("/sign-up/email", {
    email: "ann@example.com",
    password: "correct-horse-battery",
    name: "Ann",
  });
  if (response.status !== 200) {
    throw new Error(`sign-up failed: ${response.status} ${response.text}`);
  }
  return response.json.user.id as string;
}

const lanes = adapterLanes();

describe.each(lanes)("$name", (lane) => {
  test("keeps one user across sign-up, every sign-in method and unlinking", async () => {
    const { auth, client, rows } = await open(lane);
    const annId = await signUp(client);
    const visitor = createClient(auth);

    const signedUp = await visitor.post(
      "/telegram/signin",
      await signWidgetData({
        id: TELEGRAM_ID,
        first_name: "Zoë 🦄",
        last_name: "Ünïcødé مرحبا",
        username: "zoe",
      })
    );
    const userId = signedUp.json.user.id;
    const user = async () =>
      (await rows("user")).find((row) => row.id === userId)!;
    const accounts = async () =>
      (await rows("account"))
        .filter((account) => account.userId === userId)
        .map((account) => [account.providerId, account.accountId])
        .sort();

    expect(signedUp.status).toBe(200);
    expect(await user()).toMatchObject({
      name: "Zoë 🦄 Ünïcødé مرحبا",
      email: "8306595751@telegram.placeholder.invalid",
      emailVerified: false,
      telegramId: "8306595751",
      telegramUsername: "zoe",
    });

    visitor.clearCookies();
    const oidc = await signInWithTelegramOIDC(visitor, telegramMock);
    expect(oidc.location).toBe("/dashboard");
    expect((await visitor.get("/get-session")).json.user.id).toBe(userId);
    expect(await accounts()).toEqual([
      ["telegram", "8306595751"],
      ["telegram-oidc", "12224742808376279442"],
    ]);

    // The username was removed in Telegram: it is stored as null.
    visitor.clearCookies();
    const miniApp = await visitor.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: TELEGRAM_ID }),
    });
    expect(miniApp.json.user.id).toBe(userId);
    expect((await user()).telegramUsername).toBeNull();

    const unlink = await visitor.post("/telegram/unlink", {});
    expect(unlink.status).toBe(200);
    expect(await accounts()).toEqual([
      ["telegram-oidc", "12224742808376279442"],
    ]);

    // Ann links and unlinks another Telegram user, who then is a new user.
    const payload = await signWidgetData({ id: 42 });
    expect((await client.post("/telegram/link", payload)).status).toBe(200);
    expect((await client.post("/telegram/unlink", {})).status).toBe(200);
    const ann = (await rows("user")).find((row) => row.id === annId)!;
    expect(ann.telegramId).toBeNull();
    const stranger = await createClient(auth).post("/telegram/signin", payload);
    expect(stranger.status).toBe(200);
    expect(await rows("user")).toHaveLength(3);
  });

  // Serial, uuid and ObjectId columns come back, and are compared, in the
  // driver's own type; PostgreSQL also rejects a parameter of another type.
  test.each(lane.ids)("tells account owners apart with %s ids", async (ids) => {
    const { auth, client } = await open(
      lane,
      ids === "default" ? {} : { advanced: { database: { generateId: ids } } }
    );
    await signInWithTelegramOIDC(client, telegramMock);
    const other = createClient(auth);
    const otherId = await signUp(other);
    const payload = await signWidgetData({ id: TELEGRAM_ID });

    const self = await client.post("/telegram/link", payload);
    const foreign = await other.post("/telegram/link", payload);
    const again = await client.post("/telegram/link", payload);

    expect(self.status).toBe(200);
    expect(foreign.json.code).toBe("TELEGRAM_ALREADY_LINKED_OTHER");
    expect(again.json.code).toBe("TELEGRAM_ALREADY_LINKED_SELF");

    // Duplicate rows of one owner are harmless; a third row of another is not.
    const { internalAdapter } = await auth.$context;
    const key = { providerId: "telegram", accountId: String(TELEGRAM_ID) };
    const { user } = (await client.get("/get-session")).json;
    await internalAdapter.createAccount({ ...key, userId: user.id });
    const duplicate = await client.post("/telegram/signin", payload);
    await internalAdapter.createAccount({ ...key, userId: otherId });
    const ambiguous = await client.post("/telegram/signin", payload);

    expect(duplicate.json.user.id).toBe(user.id);
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.json.code).toBe("TELEGRAM_ALREADY_LINKED_OTHER");
  });
});

describe.each(lanes.filter((lane) => lane.transactions))(
  "$name, shared by two servers",
  (lane) => {
    // No common memory: only the unique user.email can refuse a second user.
    test("signs concurrent first sign-ins on both into a single user", async () => {
      let creating = 0;
      let release!: () => void;
      const bothCreating = new Promise<void>((resolve) => {
        release = resolve;
      });
      const first = await open(lane, {
        databaseHooks: {
          user: {
            create: {
              // Both servers have looked the user up before either creates it.
              before: async () => {
                creating += 1;
                if (creating === 2) {
                  release();
                }
                await bothCreating;
              },
            },
          },
        },
      });
      const second = await attach(first);

      const responses = await Promise.all([
        createClient(first.auth).post(
          "/telegram/signin",
          await signWidgetData({ id: TELEGRAM_ID })
        ),
        createClient(second.auth).post("/telegram/miniapp/signin", {
          initData: await signInitData({ id: TELEGRAM_ID }),
        }),
      ]);

      const users = await first.rows("user");
      expect(users).toHaveLength(1);
      expect(await first.rows("account")).toHaveLength(1);
      expect(
        responses.map(({ status, json }) => [status, json.session?.userId])
      ).toEqual(new Array(2).fill([200, users[0]!.id]));
    });
  }
);

describe.each(lanes.filter((lane) => !lane.transactions))(
  "$name, which does not roll back",
  (lane) => {
    test("never stores an OIDC account whose key or owner an account hook changed", async () => {
      let change = {};
      const { auth, client, rows } = await open(lane, {
        databaseHooks: {
          account: {
            create: {
              before: async (account) =>
                account.providerId === "telegram-oidc"
                  ? { data: { ...account, ...change } }
                  : undefined,
            },
          },
        },
      });
      // A real second owner, so that no foreign key refuses the write instead.
      const otherId = await signUp(createClient(auth));
      await client.post("/telegram/miniapp/signin", {
        initData: await signInitData({ id: TELEGRAM_ID }),
      });
      const before = [await rows("account"), await rows("session")];

      for (change of [
        { userId: otherId },
        { accountId: "changed" },
        { providerId: "changed" },
      ]) {
        client.clearCookies();
        // biome-ignore lint/performance/noAwaitInLoops: One database, one change at a time.
        const { callback } = await signInWithTelegramOIDC(client, telegramMock);

        expect(callback.status).toBe(409);
        expect(callback.json.code).toBe("TELEGRAM_ALREADY_LINKED_OTHER");
        expect(client.hasSession()).toBe(false);
        expect([await rows("account"), await rows("session")]).toEqual(before);
      }
    });
  }
);
