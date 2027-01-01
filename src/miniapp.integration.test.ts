import { describe, expect, it, it as test } from "vitest";
import {
  createMemoryAuth,
  signInitData,
  signInitParams,
} from "./testing/harness";

const miniApp = (options = {}) => ({ miniApp: { enabled: true, ...options } });

describe("Mini App sign-in", () => {
  // Opened from the attachment menu in a private chat, initData also carries
  // the chat partner (`receiver`)
  // (https://core.telegram.org/bots/webapps#webappinitdata).
  it("signs in the user who opened the Mini App, never the chat partner", async () => {
    const { client, db } = createMemoryAuth(miniApp());

    const response = await client.post("/telegram/miniapp/signin", {
      initData: await signInitData(
        { id: 7, first_name: "Ann" },
        {
          receiver: '{"id":99,"first_name":"Bob","is_bot":false}',
          chat_type: "private",
        }
      ),
    });

    const session = await client.get("/get-session");
    expect(response.status).toBe(200);
    expect(session.json.user).toMatchObject({ telegramId: "7", name: "Ann" });
    expect(db.user).toHaveLength(1);
  });

  // `user` is optional in Telegram's initData; a null one was a 500 (#58).
  it.each([
    ["without a user", {}, "NO_USER_IN_INIT_DATA"],
    ["with a null user", { user: "null" }, "INVALID_MINI_APP_DATA_STRUCTURE"],
  ])("answers 400 for signed initData %s", async (_case, user, code) => {
    const { client, db } = createMemoryAuth(miniApp());

    const response = await client.post("/telegram/miniapp/signin", {
      initData: await signInitParams({
        auth_date: String(Math.floor(Date.now() / 1000)),
        query_id: "AAHdF6IQAAAAAN0XohDhrOrc",
        ...user,
      }),
    });

    expect(response.status).toBe(400);
    expect(response.json.code).toBe(code);
    expect(db.user).toHaveLength(0);
  });

  it.each([
    ["miniApp.allowAutoSignin", miniApp({ allowAutoSignin: false })],
    ["autoCreateUser", { ...miniApp(), autoCreateUser: false }],
  ])("answers 404 for a new user when %s is false", async (_case, options) => {
    const { client, db } = createMemoryAuth(options);

    const response = await client.post("/telegram/miniapp/signin", {
      initData: await signInitData({ id: 7 }),
    });

    expect(response.status).toBe(404);
    expect(response.json.code).toBe("MINI_APP_AUTO_SIGNIN_DISABLED");
    expect(db.user).toHaveLength(0);
  });

  // Without signature checks the bot token has no use on this route.
  it("accepts unsigned data without a bot token when validation is off", async () => {
    const { client } = createMemoryAuth({
      botToken: "",
      loginWidget: false,
      ...miniApp({ validateInitData: false }),
    });

    const response = await client.post("/telegram/miniapp/signin", {
      initData: `user=${encodeURIComponent('{"id":7,"first_name":"Ann"}')}&auth_date=1&hash=x`,
    });

    expect(response.status).toBe(200);
    expect(response.json.user.telegramId).toBe("7");
  });
});

describe("Mini App initData on both endpoints", () => {
  it("is refused when tampered with", async () => {
    const { client, db } = createMemoryAuth(miniApp());
    const initData = (await signInitData({ id: 7 })).replace("Ann", "Bob");

    const signIn = await client.post("/telegram/miniapp/signin", { initData });
    const validate = await client.post("/telegram/miniapp/validate", {
      initData,
    });

    expect(signIn.status).toBe(401);
    expect(signIn.json.code).toBe("INVALID_MINI_APP_INIT_DATA");
    expect(validate.json).toEqual({ valid: false, data: null });
    expect(db.user).toHaveLength(0);
  });

  it("is required", async () => {
    const { client } = createMemoryAuth(miniApp());

    const signIn = await client.post("/telegram/miniapp/signin", {});
    const validate = await client.post("/telegram/miniapp/validate", {});

    expect([signIn.status, signIn.json.code]).toEqual([
      400,
      "INIT_DATA_REQUIRED",
    ]);
    expect([validate.status, validate.json.code]).toEqual([
      400,
      "INIT_DATA_REQUIRED",
    ]);
  });
});

test("/telegram/miniapp/validate returns decoded data without signing anyone in", async () => {
  const { client, db } = createMemoryAuth(miniApp());

  const response = await client.post("/telegram/miniapp/validate", {
    initData: await signInitData(
      { id: 7, username: "ann" },
      {
        chat: '{"id":-100123,"type":"supergroup","title":"Ann’s group"}',
        start_param: "ref123",
        can_send_after: "10",
      }
    ),
  });

  expect(response.json).toMatchObject({
    valid: true,
    data: {
      user: { id: 7, username: "ann" },
      chat: { id: -100123, type: "supergroup", title: "Ann’s group" },
      start_param: "ref123",
      can_send_after: 10,
    },
  });
  expect(db.user).toHaveLength(0);
  expect(client.hasSession()).toBe(false);
});
