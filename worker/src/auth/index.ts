// "clanker-drive/auth": the sign-in building blocks hosts embedding clanker-drive share with the self-hosted
// drive, so fixes land in one place. WebCrypto and plain Request only: nothing here touches a Durable Object
// or SQLite. Storage stays the host's, behind the small interfaces below (LoginChallengeKeyStore).

export * from "./webauthn.ts";
export { clientIp, clientKey, ipDisplayPrefix, isIpv6Key } from "./client-ip.ts";
export {
  LOGIN_CHALLENGE_LENGTH,
  LOGIN_CHALLENGE_TTL_MS,
  LoginChallenges,
  loginChallengeExpiry,
  newLoginChallengeKey,
  type LoginChallengeKeyStore,
} from "./login-challenge.ts";
