import { betterAuth } from "better-auth";
import { telegram } from "better-auth-telegram";

export const auth = betterAuth({
  plugins: [telegram({ botUsers: { enabled: true } })],
});
