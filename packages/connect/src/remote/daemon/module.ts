// Entry the omp daemon's `cgsconnect` module imports (patch P12): `open(stateDir, key, params)` returns the unit omp
// manages. The unit's persistent state lives in `params.stateFile` (next to the account in the agent dir, so the omp
// process can read the switch without waking the daemon), else under the module's own state dir.
import path from "node:path";
import { defaultDeps, RemoteUnit, type Configure, type ProviderConfigure } from "./unit.ts";
import type { LiveTunnel } from "./live.ts";
import type { DiagnosticSink } from "../../diagnostics.ts";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { BenchExtensionModule } from "../../bench/host.ts";

type Exit = { exitCode?: number; reason?: string };

export interface RemoteDaemonUnit {
  label: string;
  ready: Promise<void>;
  exited: Promise<Exit>;
  pids(): number[];
  busy(): boolean;
  attach(tunnel: LiveTunnel, channel: string | undefined): void;
  stop(reason: string): Promise<void>;
  invoke(method: string, params: unknown): Promise<unknown>;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

function text(params: unknown, name: string): string {
  const v = record(params)[name];
  if (typeof v !== "string" || v === "") throw new Error(`${name}_required`);
  return v;
}

function providerConfigureFrom(params: unknown): ProviderConfigure {
  const p = record(params);
  const command = Array.isArray(p.command) && p.command.every((c) => typeof c === "string") ? (p.command as string[]) : null;
  if (!command || command.length === 0) throw new Error("command_required");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(record(p.env))) if (typeof v === "string") env[k] = v;
  return { agentDir: text(p, "agentDir"), command, env };
}

function configureFrom(params: unknown): Configure {
  const p = record(params);
  const command = Array.isArray(p.command) && p.command.every((c) => typeof c === "string") ? (p.command as string[]) : null;
  if (!command || command.length === 0) throw new Error("command_required");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(record(p.env))) if (typeof v === "string") env[k] = v;
  const deviceId = typeof p.deviceId === "number" && Number.isSafeInteger(p.deviceId) && p.deviceId > 0 ? p.deviceId : undefined;
  const userId = typeof p.userId === "number" && Number.isSafeInteger(p.userId) && p.userId > 0 ? p.userId : undefined;
  const logicalSite = typeof p.logicalSite === "string" && p.logicalSite ? p.logicalSite : undefined;
  const warmCwd = typeof p.warmCwd === "string" && path.isAbsolute(p.warmCwd) ? p.warmCwd : undefined;
  const deviceKind = typeof p.deviceKind === "string" && p.deviceKind !== "" ? p.deviceKind : undefined;
  return {
    baseUrl: text(p, "baseUrl"),
    accessToken: text(p, "accessToken"),
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    ...(logicalSite ? { logicalSite } : {}),
    deviceName: text(p, "deviceName"),
    agentDir: text(p, "agentDir"),
    command,
    env,
    ...(warmCwd ? { warmCwd } : {}),
    ...(deviceKind ? { deviceKind } : {}),
  };
}
async function loadCompiledBenchExtension(): Promise<BenchExtensionModule | null> {
  const url = new URL("../../bench/extension.js", import.meta.url);
  if (!fs.existsSync(fileURLToPath(url))) return null;
  // Optional --bench extension compiled only into local bench builds (ADR 0086); absent in open-source releases.
  return (await import(url.href)) as BenchExtensionModule;
}

export async function open(stateDir: string, key: string, params: unknown, warn?: DiagnosticSink): Promise<RemoteDaemonUnit> {
  const given = record(params).stateFile;
  const file = typeof given === "string" && path.isAbsolute(given) ? given : path.join(stateDir, `${key}.json`);
  const unit = new RemoteUnit({ ...defaultDeps(file), warn, benchExtension: loadCompiledBenchExtension });
  await unit.init();
  const exited = Promise.withResolvers<Exit>();
  return {
    label: "CGS remote access",
    ready: Promise.resolve(),
    exited: exited.promise,
    pids: () => [],
    busy: () => unit.busy(),
    attach: (tunnel, channel) => unit.attach(tunnel, channel),
    async stop(reason) {
      await unit.stop();
      exited.resolve({ reason });
    },
    async invoke(method, args) {
      switch (method) {
        case "configure":
          return unit.configure(configureFrom(args));
        case "configureProviders":
          return unit.configureProviders(providerConfigureFrom(args));
        case "status":
          return unit.status();
        case "entitlement":
          return unit.entitlement();
        case "enable":
          return unit.enable();
        case "disable":
          return unit.disable();
        case "setPassword":
          return unit.setPassword(text(args, "password"));
        case "forget":
          return unit.forget();
        case "revokeBrowser":
          return unit.revokeBrowser(text(args, "id"));
        case "unlock":
          return unit.unlock();
        case "account":
          return unit.account();
        case "reports.accessToken": {
          const failedAccessToken = typeof args === "object" && args !== null ? Reflect.get(args, "failedAccessToken") : undefined;
          return unit.reportsAccessToken(typeof failedAccessToken === "string" && failedAccessToken.length ? { failedAccessToken } : undefined);
        }
        case "unconfigure":
          return unit.unconfigure();
        case "gatewayStatus":
          return unit.gatewayStatus();
        case "providers.read":
          return unit.providersRead();
        case "providers.oauthStart":
          return unit.providersOAuthStart(args);
        case "providers.oauthSubmitInput":
          return unit.providersOAuthSubmitInput(args);
        case "providers.oauthCancel":
          return unit.providersOAuthCancel(args);
        case "providers.logout":
          return unit.providersLogout(args);
        case "providers.saveCustom":
          return unit.providersSaveCustom(args);
        case "providers.removeCustom":
          return unit.providersRemoveCustom(args);
        case "providers.refreshQuotas":
          return unit.providersRefreshQuotas();
        default:
          throw new Error(`unknown cgsconnect method ${method}`);
      }
    },
  };
}
