import { APIError, createAuthEndpoint } from "better-auth/api";
import { parseUserOutput } from "better-auth/db";
import { ERROR_CODES } from "./constants";
import type { TelegramPluginConfig } from "./plugin-config";
import { findOrCreateTelegramUser } from "./telegram-account";
import type { TelegramBotUser } from "./types";
import { validateTelegramBotUser } from "./verify";

/**
 * Creates the server-only bot endpoint. It has no path and is `SERVER_ONLY`,
 * so Better Auth never routes HTTP requests to it: nothing here is signed, and
 * the caller vouches for the identity (it came in a bot update).
 *
 * Registered even when `botUsers` is off, so a call reports the missing option
 * instead of "resolveTelegramUser is not a function".
 */
export function createBotUserEndpoints(config: TelegramPluginConfig) {
  return {
    resolveTelegramUser: createAuthEndpoint(
      {
        method: "POST",
        metadata: {
          SERVER_ONLY: true,
          $Infer: { body: {} as { user: TelegramBotUser } },
        },
      },
      async (ctx) => {
        if (!config.botUsersEnabled) {
          throw APIError.from("FORBIDDEN", ERROR_CODES.BOT_USERS_DISABLED);
        }
        const botUser: unknown = (ctx.body as { user?: unknown } | undefined)
          ?.user;
        if (!validateTelegramBotUser(botUser)) {
          throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_BOT_USER);
        }

        const { user, created } = await findOrCreateTelegramUser(ctx, {
          identity: {
            telegramId: String(botUser.id),
            username: botUser.username,
          },
          userData: {
            name: botUser.last_name
              ? `${botUser.first_name} ${botUser.last_name}`
              : botUser.first_name,
            ...(await config.mapBotUserToUser?.(botUser)),
          },
          allowCreate: config.autoCreateUser,
          method: "telegram-bot",
          notFound: ERROR_CODES.USER_CREATION_DISABLED,
        });

        return ctx.json({
          user: parseUserOutput(ctx.context.options, user),
          created,
        });
      }
    ),
  };
}
