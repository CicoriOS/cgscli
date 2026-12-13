// Build-time defaults live in @cgscli/connect so the desktop sidecar picks the same server (ADR 0015, ADR 0046 §4).
export { DEFAULT_CANDIDATES, candidatesFrom, cloudflareFrom, hasCustomBaseUrl, logicalOrigin } from "@cgscli/connect";
