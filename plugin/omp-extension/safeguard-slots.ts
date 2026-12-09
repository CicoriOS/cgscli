// 10-slot in-memory secret vault (CGS_SLOT_1..10) and `sensitive_input` tool (ADR 0059 §4).
// Secrets stay strictly in session memory, are never persisted to disk or transcripts, and are only injected into
// bash / eval execution environments via patch P20's `cgscli.executionEnv` hook.

export const CGS_EXECUTION_ENV_HOOK = Symbol.for("cgscli.executionEnv");
export const CGS_TOOL_TIMEOUT_PAUSE_HOOK = Symbol.for("cgscli.withToolTimeoutPause");
export const CGS_SAFEGUARD_LANGUAGE_KEY = Symbol.for("cgscli.safeguardLanguage");
const SHARED_VAULT_KEY = Symbol.for("cgscli.safeguardSlotVault");
export const MAX_SLOTS = 10;

export interface SlotStatus {
  slot: number;
  varName: string;
  occupied: boolean;
  label?: string;
}

export interface OccupiedSlotMeta {
  slot: number;
  varName: string;
  label: string;
}

export interface SlotSecretEntry {
  slot: number;
  varName: string;
  value: string;
}

export interface SlotVault {
  list(): SlotStatus[];
  occupiedSummary(): OccupiedSlotMeta[];
  activeSecrets(): SlotSecretEntry[];
  envOverrides(): Record<string, string>;
  metadata(slot: number): { label: string } | null;
  findFreeSlot(): number | null;
  set(slot: number, value: string, label: string): void;
  clear(): void;
}

export const slotVarName = (slot: number): string => `CGS_SLOT_${slot}`;

export function createSlotVault(): SlotVault {
  const entries = new Map<number, { value: string; label: string }>();

  const assertSlot = (slot: number): void => {
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
      throw new RangeError(`Invalid slot ${String(slot)}: expected integer 1..${MAX_SLOTS}`);
    }
  };

  return {
    list(): SlotStatus[] {
      const out: SlotStatus[] = [];
      for (let i = 1; i <= MAX_SLOTS; i++) {
        const entry = entries.get(i);
        out.push({
          slot: i,
          varName: slotVarName(i),
          occupied: entry !== undefined,
          ...(entry ? { label: entry.label } : {}),
        });
      }
      return out;
    },
    occupiedSummary(): OccupiedSlotMeta[] {
      const out: OccupiedSlotMeta[] = [];
      for (let i = 1; i <= MAX_SLOTS; i++) {
        const entry = entries.get(i);
        if (entry) out.push({ slot: i, varName: slotVarName(i), label: entry.label });
      }
      return out;
    },
    activeSecrets(): SlotSecretEntry[] {
      const out: SlotSecretEntry[] = [];
      for (let i = 1; i <= MAX_SLOTS; i++) {
        const entry = entries.get(i);
        if (entry) out.push({ slot: i, varName: slotVarName(i), value: entry.value });
      }
      return out;
    },
    envOverrides(): Record<string, string> {
      const env: Record<string, string> = {};
      for (let i = 1; i <= MAX_SLOTS; i++) {
        const entry = entries.get(i);
        if (entry) env[slotVarName(i)] = entry.value;
      }
      return env;
    },
    metadata(slot: number): { label: string } | null {
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) return null;
      const entry = entries.get(slot);
      return entry ? { label: entry.label } : null;
    },
    findFreeSlot(): number | null {
      for (let i = 1; i <= MAX_SLOTS; i++) {
        if (!entries.has(i)) return i;
      }
      return null;
    },
    set(slot: number, value: string, label: string): void {
      assertSlot(slot);
      if (!value) throw new Error("Secret value cannot be empty");
      const cleanLabel = label.trim();
      if (!cleanLabel) throw new Error("Slot label cannot be empty");
      entries.set(slot, { value, label: cleanLabel });
    },
    clear(): void {
      entries.clear();
    },
  };
}

/** Shared process-level session vault so the main session and spawned subagents see the same active slots. */
export function sharedSlotVault(): SlotVault {
  const existing = Reflect.get(globalThis, SHARED_VAULT_KEY) as SlotVault | undefined;
  if (existing) return existing;
  const created = createSlotVault();
  Reflect.set(globalThis, SHARED_VAULT_KEY, created);
  return created;
}

/** Installs patch P20's per-execution hook so bash and eval cells receive active `CGS_SLOT_1..10` values. */
export function installExecutionEnvHook(vault: SlotVault): void {
  Reflect.set(globalThis, CGS_EXECUTION_ENV_HOOK, () => vault.envOverrides());
}

export interface SafeguardConfirmOptions {
  signal?: AbortSignal;
  timeout?: number;
  onTimeoutPause?: () => void;
  onTimeoutResume?: (timeoutMs: number) => void;
}

export interface SafeguardUi {
  confirm(title: string, message: string, options?: SafeguardConfirmOptions): Promise<boolean>;
  input(
    title: string,
    placeholder?: string,
    options?: { signal?: AbortSignal; timeout?: number; secret?: boolean },
  ): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setWorkingMessage?(message?: string): void;
}

export async function withToolTimeoutPause<T>(work: () => Promise<T>): Promise<T> {
  const pauseHook = Reflect.get(globalThis, CGS_TOOL_TIMEOUT_PAUSE_HOOK) as
    | (<R>(fn: () => Promise<R>) => Promise<R>)
    | undefined;
  return pauseHook ? await pauseHook(work) : await work();
}

export interface SensitiveInputParams {
  action: "list" | "set";
  slot?: number;
  label?: string;
}

export interface SensitiveInputToolOptions {
  vault: SlotVault;
  resolveUi: (ctx: { hasUI?: boolean; ui?: SafeguardUi }) => SafeguardUi | null;
  getLanguage?: () => string | null;
  typebox?: {
    Type: {
      Object(props: Record<string, unknown>, opts?: Record<string, unknown>): unknown;
      Optional(schema: unknown): unknown;
      Union(schemas: unknown[], opts?: Record<string, unknown>): unknown;
      Literal(value: string): unknown;
      Integer(opts?: Record<string, unknown>): unknown;
      String(opts?: Record<string, unknown>): unknown;
    };
  };
}

function buildParametersSchema(typebox: SensitiveInputToolOptions["typebox"]) {
  if (typebox?.Type) {
    const { Type } = typebox;
    return Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("set")], {
        description: "list: inspect occupancy of slots 1..10 without exposing values; set: prompt the user for a secret",
      }),
      slot: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 10,
          description: "Optional target slot (1..10). Omit to allocate the first free slot.",
        }),
      ),
      label: Type.Optional(
        Type.String({
          description: "Required for action=\"set\": human-readable purpose shown to the user before input.",
        }),
      ),
    });
  }
  return {
    type: "object",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["list", "set"] },
      slot: { type: "integer", minimum: 1, maximum: 10 },
      label: { type: "string" },
    },
  };
}

export function createSensitiveInputTool(options: SensitiveInputToolOptions) {
  return {
    name: "sensitive_input",
    label: "Sensitive Input",
    loadMode: "essential" as const,
    description:
      "Inspect or securely collect user secrets into local-only memory slots CGS_SLOT_1..CGS_SLOT_10. " +
      "Never ask the user to paste secrets in chat; use action=\"set\" so the client prompts with masked input and injects the secret only into bash/eval execution environments.",
    parameters: buildParametersSchema(options.typebox),
    async execute(
      _toolCallId: string,
      params: SensitiveInputParams,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: { hasUI?: boolean; ui?: SafeguardUi },
    ) {
      if (params.action === "list") {
        const slots = options.vault.list();
        const lines = slots.map((s) =>
          s.occupied ? `- Slot ${s.slot} (${s.varName}): occupied — ${s.label}` : `- Slot ${s.slot} (${s.varName}): free`,
        );
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { slots },
        };
      }

      if (params.action !== "set") {
        return {
          isError: true,
          content: [{ type: "text", text: `Unsupported sensitive_input action: ${String(params.action)}` }],
          details: {},
        };
      }

      const label = typeof params.label === "string" ? params.label.trim() : "";
      if (!label) {
        return {
          isError: true,
          content: [{ type: "text", text: 'sensitive_input with action="set" requires a non-empty label describing the secret purpose.' }],
          details: {},
        };
      }

      let targetSlot: number;
      if (params.slot !== undefined) {
        if (!Number.isInteger(params.slot) || params.slot < 1 || params.slot > MAX_SLOTS) {
          return {
            isError: true,
            content: [{ type: "text", text: `Invalid slot ${String(params.slot)}: must be an integer between 1 and ${MAX_SLOTS}.` }],
            details: {},
          };
        }
        targetSlot = params.slot;
      } else {
        const free = options.vault.findFreeSlot();
        if (free === null) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "All 10 secret slots (CGS_SLOT_1..CGS_SLOT_10) are occupied. Call sensitive_input with action=\"list\" and explicitly choose a slot (1..10) to overwrite.",
              },
            ],
            details: { full: true },
          };
        }
        targetSlot = free;
      }

      const ui = options.resolveUi(ctx);
      if (!ui) {
        return {
          isError: true,
          content: [{ type: "text", text: "Cannot prompt for sensitive_input: no interactive UI is attached to this session." }],
          details: {},
        };
      }

      const varName = slotVarName(targetSlot);
      const existing = options.vault.metadata(targetSlot);

      const zh = typeof options.getLanguage?.() === "string" && /^zh\b|chinese/i.test(options.getLanguage()!.trim());
      return await withToolTimeoutPause(async () => {
        if (existing) {
          const confirmed = await ui.confirm(
            zh ? `覆盖 ${varName}` : `Overwrite ${varName}`,
            zh
              ? `要覆盖槽位 ${targetSlot}（当前用途：${existing.label}）并写入“${label}”吗？`
              : `Overwrite Slot ${targetSlot} (current purpose: ${existing.label}) with "${label}"?`,
            { signal },
          );
          if (!confirmed) {
            return {
              isError: true,
              content: [{ type: "text", text: `User cancelled overwriting Slot ${targetSlot} (${varName}); the existing secret remains unchanged.` }],
              details: { cancelled: true, slot: targetSlot, varName },
            };
          }
        }

        const promptTitle = zh
          ? existing
            ? `请输入 ${varName} 的新密钥（覆盖槽位 ${targetSlot}，当前用途：${existing.label}）`
            : `请输入 ${varName} 的密钥（用途：${label}）`
          : existing
            ? `Enter new secret for ${varName} (overwriting Slot ${targetSlot}, current purpose: ${existing.label})`
            : `Enter secret for ${varName} (purpose: ${label})`;
        const entered = await ui.input(promptTitle, zh ? `用途：${label}` : `Purpose: ${label}`, {
          signal,
          secret: true,
        });
        if (entered === undefined || entered.length === 0) {
          return {
            isError: true,
            content: [{ type: "text", text: `User cancelled or provided empty input; Slot ${targetSlot} (${varName}) was not written.` }],
            details: { cancelled: true, slot: targetSlot, varName },
          };
        }

        options.vault.set(targetSlot, entered, label);
        return {
          content: [
            {
              type: "text",
              text:
                `Securely stored in Slot ${targetSlot} (env var: ${varName}, purpose: ${label}). ` +
                `Plaintext remains strictly in local session memory and was not added to conversation history; read it in bash/eval via $${varName} / os.environ["${varName}"] / process.env.${varName}.`,
            },
          ],
          details: { slot: targetSlot, varName, label, overwritten: existing !== null },
        };
      });
    },
  };
}
