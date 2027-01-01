export declare function findMemberByTelegramId(telegramId: string): Promise<{
  user_id: number;
  user_name: string;
  user_nick: string;
  role: string;
} | null>;
