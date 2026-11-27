// Account state of the CGS extension: the stored client credential (kept in @cgscli/connect, so the desktop sidecar
// reads the same file without importing this extension) and the model list, prices and capabilities fetched with it.
// Server calls leave through the cgsconnect router; the provider hub's manifest feeds omp on login and restart.
export {
  ANTIGRAVITY_KEY_ENV,
  CURRENCY_ENV,
  SECRET_ENV,
  applyCredentialEnv,
  applyCurrencyEnv,
  credentialsPath,
  fetchModelCapabilities,
  fetchModelIds,
  fetchPricing,
  parseCurrency,
  parseModelCapabilities,
  readAccount,
  writeAccount,
  type Account,
  type Currency,
  type FetchVia as Via,
  type Pricing,
} from "@cgscli/connect";
