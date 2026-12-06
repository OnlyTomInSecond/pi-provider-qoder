import crypto from "node:crypto";
import { getGatewayCosyVersion } from "../cosy-version.js";
import { LruMap } from "../lru.js";

/**
 * Run-scoped request identity, mirroring the official qodercli (>=1.1.x)
 * lifecycle instead of minting a fresh identity per HTTP request.
 *
 * qodercli creates one AgentLifecycle per user prompt ("run") and threads that
 * run's `requestSetId` + `business` (stable `id`/`name`/`begin_at`, with a
 * `stage` that advances init -> start -> processing) through *every* model
 * request of the run — including tool rounds, retries and subagent calls. The
 * server therefore groups the whole agentic execution under one request set,
 * and the Qoder credit ledger shows it as a single aggregated entry.
 *
 * pi drives one HTTP request per model round, and this plugin previously
 * previously re-derived `request_set_id` from a hash of the whole (growing)
 * message list, while minting a brand-new `business.id` with `stage:"start"`
 * on every request. Each round therefore looked like a separate, never-finished
 * run — which is why the ledger filled with many short, small credit rows.
 *
 * A run boundary is inferred from the message tail: when the conversation ends
 * with tool results that pair with the previous assistant message's tool_calls,
 * the request continues the current run; otherwise (a fresh user message, a
 * retry from a clean state, a new session) a new run starts.
 */

export type QoderRunMessage = {
  role: "user" | "assistant" | "tool" | "system";
  content?: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{ id?: string }>;
};

export interface QoderRunBusiness {
  product: string;
  version: string;
  type: string;
  id: string;
  name: string;
  begin_at: number;
  stage: QoderRunStage;
  /**
   * Upstream model key the run was started with (`dfmodel`, `auto`, ...).
   * qodercli attaches it to the run's business identity (and repeats it in the
   * BUSINESS_FINISH event), so the ledger can attribute the run to a model
   * instead of falling back to the catalog default.
   */
  model_key: string;
}

/**
 * qodercli's run lifecycle stages: `init` at creation, `start` on the first
 * model request, `processing` on every later one, plus the terminal
 * `complete`/`abort`/`error` set by the run's closing BUSINESS_FINISH event.
 */
export type QoderRunStage = "init" | "start" | "processing" | QoderRunTerminalStage;
/** Stages a finished run may end in. */
export type QoderRunTerminalStage = "complete" | "abort" | "error";

interface QoderRunState {
  requestSetId: string;
  business: QoderRunBusiness;
}

/** Maximum number of in-flight runs remembered per process (evict least-recently-used). */
const MAX_RUN_STATES = 64;

const runStates = new LruMap<string, QoderRunState>(MAX_RUN_STATES);

/** Empty the run registry. Exposed for tests only. */
export function clearQoderRunRegistry(): void {
  runStates.clear();
}

/**
 * True when `messages` ends in an unfinished tool round: trailing `tool`
 * results whose ids were declared by the last assistant tool_calls message.
 * Used to decide whether a request continues the current agentic run.
 */
export function isToolRoundContinuation(messages: readonly QoderRunMessage[]): boolean {
  let i = messages.length - 1;
  const openToolCallIds = new Set<string>();
  while (i >= 0) {
    const message = messages[i];
    if (message.role !== "tool") break;
    if (message.tool_call_id) openToolCallIds.add(message.tool_call_id);
    i--;
  }
  if (openToolCallIds.size === 0) return false;

  while (i >= 0) {
    const message = messages[i];
    if (message.role === "assistant") {
      const declared = (message.tool_calls ?? [])
        .map((tc) => tc?.id)
        .filter((id): id is string => typeof id === "string");
      return declared.some((id) => openToolCallIds.has(id));
    }
    if (message.role === "user") return false;
    i--;
  }
  return false;
}

/** qodercli truncates the run display name to 10 chars for agent runs. */
function runDisplayName(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 10 ? trimmed.slice(0, 10) : trimmed;
}

/**
 * Build the run's business identity.
 *
 * qodercli keys the run by `request_set_id` and uses **the same value** as
 * `business.id`: a captured 1.1.106 request carries
 * `request_set_id === business.id === <uuid>` (and the closing event repeats
 * it). Minting a second, independent uuid here splits the run from the ledger's
 * view of it — the closing event's `business.id` would name an id no request
 * ever carried, so the run cannot be matched to its model or its requests.
 */
function createBusiness(product: string, name: string, modelKey: string, requestSetId: string): QoderRunBusiness {
  return {
    product,
    // business.version carries the client version (qodercli pins its own);
    // mirror the dynamic COSY client identity this plugin signs requests with.
    version: getGatewayCosyVersion(),
    type: "agent",
    id: requestSetId,
    name: runDisplayName(name),
    begin_at: Date.now(),
    stage: "init",
    model_key: modelKey,
  };
}

function advanceStage(business: QoderRunBusiness): void {
  // init -> start (first request) -> processing (all later requests).
  if (business.stage === "init") business.stage = "start";
  else if (business.stage === "start") business.stage = "processing";
}

export interface QoderRunRequest {
  mode: string;
  model: string;
  sessionId: string;
  /** Normalized (post-transform) messages sent in this request. */
  messages: readonly QoderRunMessage[];
  /** Text of the current user prompt (used for the business display name). */
  lastUserText: string;
  /** Reuse the current run even though the continuation adds a fresh user turn. */
  resume?: boolean;
  product: string;
}

export interface QoderRunIdentity {
  /** Stable for every model request that belongs to the same agentic run. */
  requestSetId: string;
  /** Run-scoped business object, stable id/name/begin_at with advancing stage. */
  business: QoderRunBusiness;
}

/**
 * Map a finished stream's stop reason onto qodercli's terminal run stage
 * (`IDc`): an abort is `abort`, an error is `error`, everything else `complete`.
 */
export function runTerminalStage(stopReason: string): QoderRunTerminalStage {
  if (stopReason === "aborted") return "abort";
  if (stopReason === "error") return "error";
  return "complete";
}

/**
 * Return the run identity for this request, creating (or reusing) the
 * run-scoped state keyed by mode/model/session.
 */
export function getQoderRunIdentity(input: QoderRunRequest): QoderRunIdentity {
  const key = `${input.mode}:${input.model}:${input.sessionId}`;
  const continuation = input.resume || isToolRoundContinuation(input.messages);

  let state = continuation ? runStates.get(key) : undefined;
  if (!state) {
    // One id for both: qodercli's request_set_id IS its business.id.
    const requestSetId = crypto.randomUUID();
    state = {
      requestSetId,
      business: createBusiness(input.product, input.lastUserText, input.model, requestSetId),
    };
    runStates.set(key, state);
  }
  advanceStage(state.business);

  return { requestSetId: state.requestSetId, business: { ...state.business } };
}
