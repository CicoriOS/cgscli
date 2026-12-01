// Client OAuth (PKCE loopback + Device Code fallback) and logout live in @cgscli/connect (ADR 0046 §4, ADR 0060).
export {
  LoginError,
  deviceCodeLogin,
  oauthLogin,
  pkceLogin,
  revokeDeviceClient,
  shouldUseDeviceCode,
  type BaseOAuthOptions,
  type DeviceCodeLoginOptions,
  type LoginErrorCode,
  type LoginProgress,
  type OAuthFlowMode,
  type OAuthLoginOptions,
  type OAuthTokenResult,
  type PkceLoginOptions,
  type RevokeOptions,
} from "@cgscli/connect";
