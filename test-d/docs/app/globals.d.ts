// Names that short samples use without importing them.
declare const authClient: typeof import("./auth-client").authClient;
declare const findMemberByTelegramId: typeof import("./members").findMemberByTelegramId;
declare const telegram: typeof import("better-auth-telegram").telegram;
declare function showError(message: string | undefined): void;
