// @vitest-environment happy-dom
/**
 * The Login Widget embed in a browser: what Telegram's script receives, where
 * its logins go, and what teardown removes. The other client actions run
 * against a real server in client.integration.test.ts; here `$fetch` only
 * supplies the bot configuration the widget needs.
 */
import { createAuthClient } from "better-auth/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramClient } from "./client";
import { createTelegramWidgetActions } from "./client-widget";
import { BASE_URL, createMemoryAuth } from "./testing/harness";
import type { TelegramAuthData } from "./types";

const WIDGET_SCRIPT = "https://telegram.org/js/telegram-widget.js?24";

const ann: TelegramAuthData = {
  id: 42,
  first_name: "Ann",
  auth_date: 1_761_730_000,
  hash: "0".repeat(64),
};
const bob: TelegramAuthData = { ...ann, id: 43, first_name: "Bob" };

let $fetch: ReturnType<typeof vi.fn>;
let container: HTMLElement;

const widgets = () => createTelegramWidgetActions($fetch as any);

function addContainer(id: string) {
  const element = document.createElement("div");
  element.id = id;
  document.body.appendChild(element);
  return element;
}

/** The `data-*` attributes Telegram's script reads its options from. */
function widgetOptions(element: HTMLElement) {
  const script = element.querySelector("script")!;
  return Object.fromEntries(
    script
      .getAttributeNames()
      .filter((name) => name.startsWith("data-"))
      .map((name) => [name, script.getAttribute(name)])
  );
}

const callbackName = (element: HTMLElement) =>
  widgetOptions(element)["data-onauth"]!.replace(/\(user\)$/u, "");

/** What Telegram's widget does on login: calls `data-onauth` with `user`. */
const telegramLogsIn = (element: HTMLElement, user: TelegramAuthData) =>
  (window as any)[callbackName(element)](user) as Promise<void>;

/**
 * What telegram-widget.js?24 does: inserts its iframe before the script and
 * keeps it on the script as `_iframe`.
 */
function telegramRendersIframe(element: HTMLElement) {
  const script = element.querySelector("script")!;
  const iframe = document.createElement("iframe");
  // Only DOM ownership matters here; do not navigate to an external frame.
  iframe.srcdoc = "<!doctype html><title>Telegram fixture</title>";
  element.insertBefore(iframe, script);
  (script as any)._iframe = iframe;
}

beforeEach(() => {
  $fetch = vi.fn().mockResolvedValue({ data: { botUsername: "test_bot" } });
  document.body.innerHTML = "";
  // The widget script is already on the page unless a test removes it.
  (window as any).Telegram = { Login: {} };
  container = addContainer("telegram-login");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("embedding the widget", () => {
  it("replaces the container's content with Telegram's script and the chosen options", async () => {
    container.innerHTML = "<div>Loading…</div>";

    await widgets().initTelegramWidget(
      "telegram-login",
      {
        size: "medium",
        showUserPhoto: false,
        cornerRadius: 10,
        requestAccess: true,
        lang: "pl",
      },
      () => {}
    );

    expect([...container.children].map((child) => child.tagName)).toEqual([
      "SCRIPT",
    ]);
    expect(container.querySelector("script")!.src).toBe(WIDGET_SCRIPT);
    expect(widgetOptions(container)).toEqual({
      "data-telegram-login": "test_bot",
      "data-size": "medium",
      "data-userpic": "false",
      "data-radius": "10",
      "data-request-access": "write",
      "data-lang": "pl",
      "data-onauth": expect.stringMatching(/^\w+\(user\)$/u),
    });
  });

  it("redirect mode uses data-auth-url, by default without asking for write access", async () => {
    const widget = await widgets().initTelegramWidgetRedirect(
      container,
      "/auth/callback"
    );

    expect(widgetOptions(container)).toEqual({
      "data-telegram-login": "test_bot",
      "data-size": "large",
      "data-userpic": "true",
      "data-radius": "20",
      "data-auth-url": "/auth/callback",
    });
    widget.destroy();
    expect(container.children).toHaveLength(0);
  });

  it("works with an auth client whose requests throw on errors", async () => {
    const { auth } = createMemoryAuth();
    const client = createAuthClient({
      baseURL: BASE_URL,
      plugins: [telegramClient()],
      fetchOptions: {
        throw: true,
        customFetchImpl: (input, init) =>
          auth.handler(new Request(input, init)),
      },
    });

    await client.initTelegramWidget(container, {}, () => {});

    expect(widgetOptions(container)["data-telegram-login"]).toBe("test_bot");
  });

  it.each([
    [
      "a failed configuration request",
      { data: null, error: { status: 503 } },
      "Failed to get Telegram config",
    ],
    [
      "an empty bot username",
      { data: { botUsername: "" } },
      "botUsername is required",
    ],
  ])(
    "rejects on %s and keeps the existing content",
    async (_case, config, message) => {
      container.textContent = "Please try again";
      $fetch.mockResolvedValueOnce(config);

      await expect(
        widgets().initTelegramWidget(container, {}, () => {})
      ).rejects.toThrow(message);

      expect(container.innerHTML).toBe("Please try again");
    }
  );
});

describe("delivering logins to onAuth", () => {
  it("routes each widget's login to its own onAuth, even when created in the same millisecond", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const other = addContainer("widget-b");
    const onAuthA = vi.fn();
    const onAuthB = vi.fn();
    await widgets().initTelegramWidget(container, {}, onAuthA);
    await widgets().initTelegramWidget(other, {}, onAuthB);

    await telegramLogsIn(container, ann);
    await telegramLogsIn(other, bob);

    expect(onAuthA).toHaveBeenCalledExactlyOnceWith(ann);
    expect(onAuthB).toHaveBeenCalledExactlyOnceWith(bob);
  });

  it("contains a rejected onAuth and still delivers the next login", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onAuth = vi.fn().mockRejectedValueOnce(new Error("sign-in failed"));
    await widgets().initTelegramWidget(container, {}, onAuth);

    await telegramLogsIn(container, ann);
    await telegramLogsIn(container, bob);

    expect(onAuth.mock.calls).toEqual([[ann], [bob]]);
  });
});

describe("teardown and re-rendering (React refs, StrictMode, HMR)", () => {
  /** Holds the next configuration request until `answer` is called. */
  function pendingConfig() {
    let answer!: (config: unknown) => void;
    $fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      })
    );
    return { answer };
  }

  it("destroy() removes the script, Telegram's iframe and the global callback", async () => {
    const widget = await widgets().initTelegramWidget(container, {}, () => {});
    const name = callbackName(container);
    telegramRendersIframe(container);
    expect(name in window).toBe(true);

    widget.destroy();

    expect(container.children).toHaveLength(0);
    expect(name in window).toBe(false);
  });

  it("destroy() leaves a widget rendered later into the same container alone", async () => {
    const first = await widgets().initTelegramWidget(container, {}, () => {});
    telegramRendersIframe(container);
    const laterLogin = vi.fn();
    await widgets().initTelegramWidget(container, {}, laterLogin);
    telegramRendersIframe(container);

    first.destroy();
    await telegramLogsIn(container, bob);

    expect([...container.children].map((child) => child.tagName)).toEqual([
      "IFRAME",
      "SCRIPT",
    ]);
    expect(laterLogin).toHaveBeenCalledExactlyOnceWith(bob);
  });

  it("keeps the newest widget when an older configuration arrives last", async () => {
    const oldConfig = pendingConfig();
    const newConfig = pendingConfig();
    const oldLogin = vi.fn();
    const newLogin = vi.fn();
    const older = widgets().initTelegramWidget(container, {}, oldLogin);
    const newer = widgets().initTelegramWidget(container, {}, newLogin);

    newConfig.answer({ data: { botUsername: "current_bot" } });
    await newer;
    oldConfig.answer({ data: { botUsername: "obsolete_bot" } });
    (await older).destroy();
    await telegramLogsIn(container, ann);

    expect(widgetOptions(container)["data-telegram-login"]).toBe("current_bot");
    expect(newLogin).toHaveBeenCalledExactlyOnceWith(ann);
    expect(oldLogin).not.toHaveBeenCalled();
  });
});

describe("loading Telegram's widget script", () => {
  function controlScriptLoad() {
    (window as any).Telegram = undefined;
    const requested: HTMLScriptElement[] = [];
    // The network script is the boundary: complete its load/error explicitly.
    vi.spyOn(document.head, "appendChild").mockImplementation((element) => {
      requested.push(element as HTMLScriptElement);
      return element;
    });
    return requested;
  }

  it("shares an in-flight script load and renders only after it succeeds", async () => {
    const requested = controlScriptLoad();
    const other = addContainer("widget-b");
    const first = widgets().initTelegramWidget(container, {}, () => {});
    const second = widgets().initTelegramWidget(other, {}, () => {});

    expect(requested.map((script) => script.src)).toEqual([WIDGET_SCRIPT]);
    expect(container.children).toHaveLength(0);
    requested[0]!.dispatchEvent(new Event("load"));
    await Promise.all([first, second]);

    expect(container.querySelectorAll("script")).toHaveLength(1);
    expect(other.querySelectorAll("script")).toHaveLength(1);
  });

  it("rejects a failed script load and lets a later attempt recover", async () => {
    const requested = controlScriptLoad();
    const first = widgets().initTelegramWidget(container, {}, () => {});
    requested[0]!.dispatchEvent(new Event("error"));
    await expect(first).rejects.toThrow(
      "Failed to load Telegram widget script"
    );
    expect(container.children).toHaveLength(0);

    const retry = widgets().initTelegramWidget(container, {}, () => {});
    expect(requested).toHaveLength(2);
    requested[1]!.dispatchEvent(new Event("load"));
    await retry;

    expect(container.querySelectorAll("script")).toHaveLength(1);
  });
});
