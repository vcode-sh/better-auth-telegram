// @vitest-environment node
/**
 * What counts as proof of a Telegram identity.
 *
 * The signatures are literal vectors computed independently with openssl (not
 * with this code or the test harness), so a misreading of Telegram's algorithm
 * shared by the code and the harness cannot pass:
 *
 *   widget key:   printf '%s' "$TOKEN" | openssl dgst -sha256 -binary
 *   Mini App key: printf '%s' "$TOKEN" | openssl dgst -sha256 -mac HMAC -macopt key:WebAppData
 *   hash:         printf '<data-check-string>' | openssl dgst -sha256 -mac HMAC -macopt hexkey:<key>
 *
 * The other rules are checked at the sign-in endpoints with harness signatures.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  it as test,
  vi,
} from "vitest";
import {
  createMemoryAuth,
  signInitData,
  signInitParams,
  signWidgetData,
} from "./testing/harness";
import { verifyMiniAppInitData, verifyTelegramAuth } from "./verify";

const BOT_TOKEN = "123456789:AAtesttokentesttokentesttokentest";
/** Same bot id, different secret: the key must come from the whole token. */
const SAME_BOT_OTHER_SECRET = "123456789:AAothersecret";
const AUTH_DATE = 1_761_730_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AUTH_DATE * 1000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Login Widget hash (literal vectors)", () => {
  // Fields deliberately not in alphabetical order; non-ASCII and quote in names.
  const full = {
    id: 42,
    first_name: "José",
    last_name: "O'Brien",
    username: "ann",
    photo_url: "https://t.me/i/userpic/320/ann.jpg",
    auth_date: AUTH_DATE,
    hash: "0c18e034651cb6f65700fe8abc945c991c5c6fce4e2335cd371f34bcff363d86",
  };

  it("accepts Telegram's hash over every received field, sorted, UTF-8 encoded", async () => {
    const withoutOptionalFields = {
      id: 42,
      first_name: "Ann",
      auth_date: AUTH_DATE,
      hash: "b50b91e717224887207df7d0a34eb144dd0020353b9ea2150477df0b4060ea07",
    };

    expect(await verifyTelegramAuth(full, BOT_TOKEN)).toBe(true);
    expect(await verifyTelegramAuth(withoutOptionalFields, BOT_TOKEN)).toBe(
      true
    );
  });

  it.each([
    ["another user's id", { ...full, id: 43 }, BOT_TOKEN],
    ["another secret of the same bot", full, SAME_BOT_OTHER_SECRET],
    // Both decode to the genuine bytes; only the format check refuses them.
    ["characters after the hash", { ...full, hash: `${full.hash}00` }],
    ["an uppercase hash", { ...full, hash: full.hash.toUpperCase() }],
  ])("rejects %s", async (_case, data, botToken = BOT_TOKEN) => {
    expect(await verifyTelegramAuth(data, botToken)).toBe(false);
  });
});

describe("Mini App initData hash (literal vectors)", () => {
  // As Telegram sends it: URL-encoded, fields unsorted, `\/` escaped in the
  // user JSON, and a `signature` field (Bot API 8.0+).
  const initData =
    "query_id=AAHdF6IQAAAAAN0XohDhrOrc" +
    "&user=%7B%22id%22%3A8306595751%2C%22first_name%22%3A%22Ann%22%2C%22last_name%22%3A%22Example%22%2C%22username%22%3A%22ann%22%2C%22language_code%22%3A%22en%22%2C%22allows_write_to_pm%22%3Atrue%2C%22photo_url%22%3A%22https%3A%5C%2F%5C%2Ft.me%5C%2Fi%5C%2Fuserpic%5C%2F320%5C%2Fann.svg%22%7D" +
    "&chat_instance=-3788475317572404878&chat_type=private&auth_date=1761730000" +
    "&signature=kXz3oVbV0wL3n0rZt7x1Qq9oX2y4m6n8p0r2t4v6x8z0B2D4F6H8J0L2N4P6R8T0V2X4Z6b8d0f2h4j6l8n0pA";
  const genuine =
    "2155f29ff29aece78a404c46979b49ea4d763e042e39517bff325feb7a825d77";

  it("accepts Telegram's hash over the raw decoded values, signature included", async () => {
    // Fails if signature is dropped from the check string, if the user JSON is
    // re-serialized (losing `\/`), or if the fields are not sorted.
    expect(
      await verifyMiniAppInitData(`${initData}&hash=${genuine}`, BOT_TOKEN)
    ).toBe(true);
  });

  it.each([
    ["another secret of the same bot", genuine, SAME_BOT_OTHER_SECRET],
    [
      "a hash computed without the signature field",
      "23c76e8fb305ca28de16f398a81666ae45c75f4f5ce62474ecf416e8229036c6",
      BOT_TOKEN,
    ],
    [
      "a hash keyed like the Login Widget",
      "fecf6e42e401cdf4316fff882118c0032e8ee1cdab6798289c70f9ceddd497cf",
      BOT_TOKEN,
    ],
  ])("rejects %s", async (_case, hash, botToken) => {
    expect(
      await verifyMiniAppInitData(`${initData}&hash=${hash}`, botToken)
    ).toBe(false);
  });
});

describe("ambiguous signed data", () => {
  it("rejects a Login Widget field re-split at a newline into another user's id", async () => {
    // If Telegram ever signed `first_name: "a\nid=666\nidz=Q"` for user 1,
    // these fields would produce the same check string for user 666.
    const { hash } = await signWidgetData({
      id: 1,
      first_name: "a\nid=666\nidz=Q",
    });
    const forged = {
      auth_date: AUTH_DATE,
      first_name: "a",
      id: 666,
      idz: "Q\nid=1",
      hash,
    };

    expect(await verifyTelegramAuth(forged, BOT_TOKEN)).toBe(false);
  });

  it("rejects a second hash appended to genuine Mini App initData", async () => {
    // Anyone can append it without the bot token; verification would read the
    // first value and the parsed data the last one.
    const { client, db } = createMemoryAuth({ miniApp: { enabled: true } });
    const initData = `${await signInitData({ id: 42 })}&hash=${"0".repeat(64)}`;

    const signIn = await client.post("/telegram/miniapp/signin", { initData });

    expect(signIn.status).toBe(401);
    expect(signIn.json.code).toBe("INVALID_MINI_APP_INIT_DATA");
    expect(db.user).toHaveLength(0);
  });
});

const signedInitData = async (authDate: number) => ({
  initData: await signInitData({ id: 42 }, { auth_date: String(authDate) }),
});

describe.each([
  [
    "/telegram/signin",
    (authDate: number) => signWidgetData({ id: 42, auth_date: authDate }),
  ],
  ["/telegram/miniapp/signin", signedInitData],
  ["/telegram/miniapp/validate", signedInitData],
] as const)("%s auth_date", (path, signedAt) => {
  test.each([
    ["the default 24 hours", undefined, 86_400],
    ["maxAuthAge: 60", 60, 60],
  ])(
    "is accepted up to %s old and 60 s ahead, and not a second beyond",
    async (_case, maxAuthAge, limit) => {
      const { client } = createMemoryAuth({
        ...(maxAuthAge === undefined ? {} : { maxAuthAge }),
        miniApp: { enabled: true },
      });
      const accepts = async (authDate: number) => {
        const { status, json } = await client.post(
          path,
          await signedAt(authDate)
        );
        // Sign-in answers 401 for stale data, validate `valid: false`.
        return status === 200 && json.valid !== false;
      };

      expect(await accepts(AUTH_DATE - limit - 1)).toBe(false);
      expect(await accepts(AUTH_DATE - limit)).toBe(true);
      expect(await accepts(AUTH_DATE + 60)).toBe(true);
      expect(await accepts(AUTH_DATE + 61)).toBe(false);
    }
  );
});

// Telegram ids are positive integers of at most 52 significant bits. A JSON
// number beyond 2^53 is already rounded, perhaps to another user's id.
describe("Telegram ids that cannot be a user", () => {
  it.each(["0", "9007199254740993"])("refuses id %s", async (id) => {
    const { client, db } = createMemoryAuth({ miniApp: { enabled: true } });

    const widget = await client.post(
      "/telegram/signin",
      await signWidgetData({ id: Number(id) })
    );
    const miniApp = await client.post("/telegram/miniapp/signin", {
      initData: await signInitParams({
        auth_date: String(AUTH_DATE),
        user: `{"id":${id},"first_name":"Ann"}`,
      }),
    });

    expect(widget.status).toBe(400);
    expect(widget.json.code).toBe("INVALID_AUTH_DATA");
    expect(miniApp.status).toBe(400);
    expect(miniApp.json.code).toBe("INVALID_MINI_APP_DATA_STRUCTURE");
    expect(db.user).toHaveLength(0);
  });
});
