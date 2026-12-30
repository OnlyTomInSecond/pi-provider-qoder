import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  MAX_OUTPUT_TOKENS_LIMIT,
  type QoderSettings,
  type ReasoningReplay,
  readQoderSettings,
  writeQoderSettings,
} from "./qoder-settings.js";

/**
 * `/qoder-settings` — the three knobs that control prompt/output size:
 * context window, max output tokens and prior-reasoning replay.
 */

const CONTEXT_PRESETS = [200_000, 400_000, 1_000_000] as const;
const OUTPUT_PRESETS = [DEFAULT_MAX_OUTPUT_TOKENS, 32_000, MAX_OUTPUT_TOKENS_LIMIT] as const;

const REASONING_LABELS: Record<ReasoningReplay, string> = {
  none: "none — cheapest, drops prior thinking",
  last: "last — only the current tool round",
  all: "all — qodercli behavior, most Credits",
};

function contextLabel(settings: QoderSettings): string {
  return settings.contextWindow ? `${settings.contextWindow} tokens` : "catalog default";
}

/** One-line summary used by the command, menus and `show`. */
export function describeQoderSettings(settings: QoderSettings): string {
  return [
    `Context window: ${contextLabel(settings)}`,
    `Max output tokens: ${settings.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS}`,
    `Replay prior reasoning: ${settings.replayReasoning ?? "none"}`,
  ].join("\n");
}

function positiveInteger(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const value = Number(text.trim());
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

export interface SettingsArgumentResult {
  settings?: QoderSettings;
  message: string;
  error?: boolean;
}

/** Non-interactive form: `context <tokens|default>`, `output <tokens|default>`, `reasoning <none|last|all>`, `show`, `reset`. */
export function applySettingsArguments(args: string, current: QoderSettings): SettingsArgumentResult {
  const [key, rawValue] = args.trim().split(/\s+/).filter(Boolean);
  if (!key || key === "show") return { message: describeQoderSettings(current) };
  if (key === "reset") return { settings: {}, message: "Qoder settings reset to defaults." };

  const value = rawValue?.toLowerCase();
  const next: QoderSettings = { ...current };
  if (key === "context") {
    if (value === "default") return { settings: { ...next, contextWindow: null }, message: "" };
    const window = positiveInteger(rawValue);
    if (window === undefined) return { error: true, message: "Usage: /qoder-settings context <tokens|default>" };
    return { settings: { ...next, contextWindow: window }, message: "" };
  }
  if (key === "output") {
    if (value === "default") {
      delete next.maxOutputTokens;
      return { settings: next, message: "" };
    }
    const output = positiveInteger(rawValue);
    if (output === undefined || output > MAX_OUTPUT_TOKENS_LIMIT) {
      return { error: true, message: `Usage: /qoder-settings output <1..${MAX_OUTPUT_TOKENS_LIMIT}|default>` };
    }
    return { settings: { ...next, maxOutputTokens: output }, message: "" };
  }
  if (key === "reasoning") {
    if (value !== "none" && value !== "last" && value !== "all") {
      return { error: true, message: "Usage: /qoder-settings reasoning <none|last|all>" };
    }
    return { settings: { ...next, replayReasoning: value }, message: "" };
  }
  return {
    error: true,
    message: [
      "Usage: /qoder-settings [show|reset]",
      "  context <tokens|default>   context window pi budgets for",
      "  output <tokens|default>    per-request max_tokens",
      "  reasoning <none|last|all>  replay of prior thinking",
    ].join("\n"),
  };
}

function presetLabel(tokens: number, current: number | undefined): string {
  return `${tokens}${tokens === current ? " (current)" : ""}`;
}

/** Wire the `/qoder-settings` command into the host. */
export function registerQoderSettingsUi(pi: ExtensionAPI, apply: () => void): void {
  if (typeof pi.registerCommand !== "function") return;

  const persist = (settings: QoderSettings, ctx: ExtensionContext): void => {
    const saved = writeQoderSettings(settings);
    apply();
    ctx.ui.notify(`Qoder settings saved.\n${describeQoderSettings(saved)}`, "info");
  };

  async function editContext(ctx: ExtensionContext): Promise<void> {
    const current = readQoderSettings();
    const labels = [
      "Catalog default (recommended)",
      ...CONTEXT_PRESETS.map((tokens) => presetLabel(tokens, current.contextWindow ?? undefined)),
      "Custom…",
    ];
    const choice = await ctx.ui.select("Context window", labels);
    if (!choice) return;
    if (choice.startsWith("Catalog default")) {
      persist({ ...current, contextWindow: null }, ctx);
      return;
    }
    if (choice === "Custom…") {
      const window = positiveInteger(
        await ctx.ui.input("Context window (tokens):", String(current.contextWindow ?? 200000)),
      );
      if (window === undefined) {
        ctx.ui.notify("Context window must be a positive integer.", "warning");
        return;
      }
      persist({ ...current, contextWindow: window }, ctx);
      return;
    }
    const tokens = Number(choice.split(" ")[0]);
    if (Number.isInteger(tokens) && tokens > 0) persist({ ...current, contextWindow: tokens }, ctx);
  }

  async function editOutput(ctx: ExtensionContext): Promise<void> {
    const current = readQoderSettings();
    const labels = [
      ...OUTPUT_PRESETS.map(
        (tokens) =>
          `${tokens}${tokens === DEFAULT_MAX_OUTPUT_TOKENS ? " (official qodercli default)" : ""}${tokens === current.maxOutputTokens ? " (current)" : ""}`,
      ),
      "Custom…",
    ];
    const choice = await ctx.ui.select("Max output tokens", labels);
    if (!choice) return;
    if (choice === "Custom…") {
      const tokens = positiveInteger(
        await ctx.ui.input(`Max output tokens (1..${MAX_OUTPUT_TOKENS_LIMIT}):`, String(DEFAULT_MAX_OUTPUT_TOKENS)),
      );
      if (tokens === undefined || tokens > MAX_OUTPUT_TOKENS_LIMIT) {
        ctx.ui.notify(`Max output tokens must be an integer between 1 and ${MAX_OUTPUT_TOKENS_LIMIT}.`, "warning");
        return;
      }
      persist({ ...current, maxOutputTokens: tokens }, ctx);
      return;
    }
    const tokens = Number(choice.split(" ")[0]);
    if (Number.isInteger(tokens) && tokens > 0) persist({ ...current, maxOutputTokens: tokens }, ctx);
  }

  async function editReasoning(ctx: ExtensionContext): Promise<void> {
    const current = readQoderSettings();
    const choice = await ctx.ui.select("Replay prior reasoning", Object.values(REASONING_LABELS));
    if (!choice) return;
    const mode = (Object.keys(REASONING_LABELS) as ReasoningReplay[]).find((key) => REASONING_LABELS[key] === choice);
    if (mode) persist({ ...current, replayReasoning: mode }, ctx);
  }

  pi.registerCommand("qoder-settings", {
    description: "Qoder context window / max output / reasoning replay (controls Credits)",
    handler: async (args, ctx) => {
      if (args.trim()) {
        const result = applySettingsArguments(args, readQoderSettings());
        if (result.error || !result.settings) {
          ctx.ui.notify(result.message || "Qoder settings unchanged.", result.error ? "warning" : "info");
          return;
        }
        persist(result.settings, ctx);
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify(describeQoderSettings(readQoderSettings()), "info");
        return;
      }

      for (;;) {
        const current = readQoderSettings();
        const choice = await ctx.ui.select(`Qoder settings\n${describeQoderSettings(current)}`, [
          `Context window: ${contextLabel(current)}`,
          `Max output tokens: ${current.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS}`,
          `Replay prior reasoning: ${current.replayReasoning ?? "none"}`,
          "Reset to defaults",
          "Done",
        ]);
        if (!choice || choice === "Done") return;
        if (choice.startsWith("Context window")) await editContext(ctx);
        else if (choice.startsWith("Max output tokens")) await editOutput(ctx);
        else if (choice.startsWith("Replay prior reasoning")) await editReasoning(ctx);
        else if (choice === "Reset to defaults") persist({}, ctx);
      }
    },
  });
}
