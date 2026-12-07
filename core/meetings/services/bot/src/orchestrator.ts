/**
 * The meeting bot's lifecycle STATE MACHINE — the orchestrator core.
 *
 * Depends ONLY on ports (JoinDriver, Pipeline, ActsSource, RecordingSink) + the contract
 * sinks (LifecycleSink, TranscriptSink) — no Playwright, no redis, no browser. So the
 * whole control flow is unit-testable offline (L2): inject fakes and assert the emitted
 * lifecycle.v1 sequence conforms to the schema + state machine.
 *
 *   joining ─► [join driver: awaiting_admission ─(needs_help)─► active] ─► pipeline.start
 *   needs_help is also legal from joining; an early one is held until NEEDS_HELP_EARLIEST_WHILE_JOINING_MS.
 *           ─► subscribe acts ─► await end ─► leave ─► completed
 *
 * End signals while active: an acts.v1 `leave` (→ stopped), host removal (→ evicted), or a
 * timeout (→ left_alone / max_bot_time_exceeded). Any failure short-circuits to `failed`
 * with the right failure_stage + completion_reason. Every transition is guarded by
 * `canTransition` — an illegal emit is a contract violation that throws.
 */
import type { Invocation } from './config.js';
import {
  type BotStatus,
  type CompletionReason,
  type LifecycleEvent,
  type Act,
  canTransition,
  isTerminal,
} from './contracts.js';
import { buildJoinEvidence } from './join-evidence.js';
import type {
  JoinDriver,
  JoinOutcome,
  JoinResult,
  JoinSignals,
  Pipeline,
  LifecycleSink,
  ActsSource,
  AlonenessSource,
  MediaHealthSource,
  RecordingSink,
  ControlPlaneProbe,
  BrowserFailure,
} from './ports.js';

export interface OrchestratorDeps {
  lifecycle: LifecycleSink;
  join: JoinDriver;
  pipeline: Pipeline;
  acts: ActsSource;
  aloneness: AlonenessSource;
  /** Optional (TC-903) — remote-media loss while participants remain. When it fires, the bot leaves
   *  and rejoins the same meeting in-process instead of letting the silence window expire on a call
   *  it can no longer hear. ABSENT ⇒ no recovery (the platform has no media-loss oracle). */
  mediaHealth?: MediaHealthSource;
  /** Optional — recording is gated by invocation.recordingEnabled; the core only closes it. */
  recording?: RecordingSink;
  /** Optional (#530) — the SECONDARY control-plane channel probe (redis), consulted only when
   *  the first `joining` emit is unreachable on the primary channel. ABSENT ⇒ the secondary is
   *  treated as reachable (conservative: never abort on an un-probeable channel), so the gate
   *  never turns a missing probe into a join refusal. */
  reachability?: ControlPlaneProbe;
  /** Optional — what DEGRADED the meeting without ending it (today: STT refusing every chunk).
   *  Consulted once, when a TERMINAL event is built, and merged onto it. A meeting whose STT
   *  backend was dead used to reach `completed` indistinguishable from a silent room: the faults
   *  were typed and attributed all the way to the composition root and then died in a
   *  console.error, so the emptiest possible transcript arrived with no reason attached (the #807
   *  shape). Rides lifecycle.v1 exactly as `infra_fault` does — the contract is
   *  additionalProperties:true, so this is additive.
   *  Returns `undefined` when nothing degraded. MUST NOT throw. */
  degraded?: () => Record<string, unknown> | undefined;
  /** Producer clock for lifecycle facts. Injected by tests; each logical event is stamped once
   *  before the lifecycle adapter performs any HTTP retry. */
  now?: () => string;
  /** Container resource evidence sampled at terminal emission, before browser cleanup. */
  resources?: () => LifecycleEvent['bot_resources'];
  /** Window after join start during which a joining-state `needs_help` is held. Tests shorten it;
   *  production uses NEEDS_HELP_EARLIEST_WHILE_JOINING_MS. */
  needsHelpGateMs?: number;
}

/** The dedicated non-zero exit code for a pre-join control-plane-unreachable abort (#530). On
 *  k8s each bot is a bare Pod (`--restart=Never`, `k8s_backend.py`) — the terminal exit code IS
 *  the attributable signal an operator reads in one `kubectl describe`, distinct from a real
 *  join failure (exit 1). */
export const CONTROL_PLANE_UNREACHABLE_EXIT = 3;

/** The infra-fault tag / reason-text discriminator for the control-plane-unreachable terminal
 *  (#530). NOT a lifecycle.v1 CompletionReason — the sealed enum stays untouched; attribution
 *  rides `failure_stage:"requested"` + `infra_fault` + this text + exit 3 (the C2 fork-4
 *  no-seal-bump path: existing reason + liberal reason-text, LifecycleEvent additionalProperties:true). */
export const CONTROL_PLANE_UNREACHABLE = 'control_plane_unreachable';

export interface MeetingResult {
  exitCode: number;
  status: BotStatus;
  completionReason?: CompletionReason;
}

/** Normalize a driver's join return — a bare `JoinOutcome` or a `JoinResult` — into one shape.
 * Driver text is classification-only and never crosses into durable lifecycle diagnostics. */
function normalizeJoin(r: JoinOutcome | JoinResult): JoinResult {
  return typeof r === 'string' ? { outcome: r } : r;
}

/** Terminal lifecycle fields cross a durable, user-readable boundary.  Driver exceptions and
 * platform messages can contain credentials, URLs, storage paths, or transcript text, so this
 * boundary carries only an allowlisted stage/code vocabulary. */
function terminalDetail(stage: 'joining' | 'awaiting_admission' | 'active', code: string, labelMask?: number): string {
  const mask = labelMask === undefined ? '' : ` label_mask=${labelMask}`;
  return `capture failed (stage=${stage} code=${code}${mask})`;
}

/** Largest lobby label bitmask @vexa/join can report (a 30-entry vocabulary). */
const MAX_LABEL_MASK = 0x3fffffff;

/** Terminal detail for a raw throw out of the join. Driver text is only CLASSIFIED here: a selector
 *  miss keeps its static code and, when it parses as a bounded integer, the lobby label bitmask;
 *  everything else is `join_exception`. No driver text is copied. */
function joiningCatchDetail(error: unknown, signalDetail?: string): string {
  const raw = typeof signalDetail === 'string' ? signalDetail : error instanceof Error ? error.message : '';
  if (!/\bcode=selector_not_found\b/.test(raw)) return terminalDetail('joining', 'join_exception');
  const m = /\blabel_mask=(\d+)\b/.exec(raw);
  const n = m ? Number(m[1]) : NaN;
  const valid = Number.isSafeInteger(n) && n >= 0 && n <= MAX_LABEL_MASK;
  return terminalDetail('joining', 'selector_not_found', valid ? n : undefined);
}

/** Terminal code for a non-admitted verdict. A Google Meet refusal of the knock itself
 *  (@vexa/join GOOGLE_JOIN_REFUSED) is a platform refusal, not a host rejection. */
function rejectedJoinCode(outcome: Exclude<JoinOutcome, 'admitted'>, signalDetail?: string): string {
  if (outcome === 'rejected' && typeof signalDetail === 'string' && signalDetail.startsWith('google_meet_join_refused:')) {
    return 'join_refused';
  }
  return `join_${outcome}`;
}

/**
 * The `join_evidence` block for a pre-active terminal (#1059, #1058) — WHAT failed, WHO it belongs
 * to, the stage timings, and the platform's own signal.
 *
 * WRAPPED, not trusted. `buildJoinEvidence` is already total, and this wraps it again because the
 * guarantee has to hold at the call site too: a fault in DESCRIBING a failed run must never change
 * how that run ends. The worst case here is a terminal event without the evidence block — exactly
 * what production emitted before this existed — and never a different terminal, a delayed one, or
 * a throw out of an exit path.
 */
function joinEvidenceFor(
  outcome: Exclude<JoinOutcome, 'admitted'> | 'stopped',
  stage: 'requested' | 'joining' | 'awaiting_admission',
  signals: JoinSignals | undefined,
  detail: string | undefined,
): Partial<LifecycleEvent> {
  try {
    // Classification reads the driver's signals at the source, but its raw detail is never
    // serialized.  Replace only the returned evidence detail after classification.
    const evidence = buildJoinEvidence(outcome, stage, signals ?? {});
    if (evidence && detail !== undefined) evidence.detail = detail;
    return evidence ? { join_evidence: evidence } : {};
  } catch {
    return {};
  }
}

/** Ask the driver for the signals it gathered, on the paths where no `JoinResult` came back (a raw
 *  throw, or a pre-active abort). Optional + best-effort: a driver without it, or one that throws
 *  from it, simply yields a less precise classification. */
function driverSignals(join: JoinDriver): JoinSignals | undefined {
  try {
    return join.lastSignals?.();
  } catch {
    return undefined;
  }
}

/** Map a non-admitted join verdict to the terminal completion_reason. */
const OUTCOME_FAIL: Record<Exclude<JoinOutcome, 'admitted'>, CompletionReason> = {
  rejected: 'awaiting_admission_rejected',
  timeout: 'awaiting_admission_timeout',
  blocked: 'join_failure',
  auth_missing: 'auth_session_missing',
  error: 'join_failure',
};

export interface RunOptions {
  /** A hard cap on the active phase (ms). Resolves the run with max_bot_time_exceeded.
   *  Defaults to off (0) — the live composition root derives it from automaticLeave. */
  maxActiveMs?: number;
  /** Maximum time reserved for queued recording delivery during teardown. Tests may shorten it. */
  recordingDrainMs?: number;
  /** Maximum time to wait for pipeline capture/engine teardown. Tests may shorten it. */
  pipelineStopMs?: number;
  /** Signal-only pipeline deadline used when SIGTERM arrives during an ordinary drain. */
  signalPipelineStopMs?: number;
  /** Maximum time to wait for the platform leave operation. Tests may shorten it. */
  platformLeaveMs?: number;
  /** Maximum time teardown waits for a cancelled media rejoin to settle. Tests may shorten it. */
  rejoinCancelMs?: number;
  /** Signal-only rejoin settle deadline (SIGTERM/force path). Tests may shorten it. */
  signalRejoinCancelMs?: number;
}

/** The live HTTP lifecycle adapter has an 8s terminal-callback horizon. These teardown caps reserve
 * 2s of scheduling/cleanup slack inside the 20s SIGTERM watchdog: 2s + 4s + 4s + 8s = 18s. */
export const DEFAULT_PIPELINE_STOP_MS = 2_000;
/** User/API-requested stops wait through one complete STT request horizon before publishing the
 * terminal lifecycle event. Signal-triggered teardown keeps DEFAULT_PIPELINE_STOP_MS so the worker
 * still exits inside Docker's 30s SIGTERM grace. */
export const DEFAULT_TRANSCRIPT_DRAIN_MS = 35_000;
export const DEFAULT_RECORDING_DRAIN_MS = 4_000;
export const DEFAULT_PLATFORM_LEAVE_MS = 4_000;
/** In-process rejoins a meeting run may spend on remote-media loss (TC-903). Past it the bot stays
 *  seated and the existing aloneness/silence rules decide, so a platform that keeps dropping media
 *  cannot turn the bot into a join loop. */
export const MAX_MEDIA_REJOINS = 2;
/** How long teardown waits for a cancelled rejoin to stop at its next checkpoint before it stops the
 *  pipeline on the page (TC-903), on an ordinary (non-signal) end. */
export const DEFAULT_REJOIN_CANCEL_MS = 3_000;
/** The same wait when the end came from a signal. The signal teardown must fit the 20s watchdog:
 *  1s rejoin settle + 2s pipeline + 4s recording + 4s withdraw/leave + 8s terminal callback = 19s. */
export const DEFAULT_SIGNAL_REJOIN_CANCEL_MS = 1_000;

export function rejoinCancelBudgetMs(fromSignal: boolean, override?: number, signalOverride?: number): number {
  return fromSignal
    ? (signalOverride ?? DEFAULT_SIGNAL_REJOIN_CANCEL_MS)
    : (override ?? DEFAULT_REJOIN_CANCEL_MS);
}

export function pipelineStopBudgetMs(fromSignal: boolean, override?: number): number {
  return override ?? (fromSignal ? DEFAULT_PIPELINE_STOP_MS : DEFAULT_TRANSCRIPT_DRAIN_MS);
}

/** The earliest point (from join start) at which a `needs_help` raised while still `joining` is sent.
 *  An earlier joining-state escalation is held, not dropped, until this point. */
export const NEEDS_HELP_EARLIEST_WHILE_JOINING_MS = 240_000;

/** Required ports — missing any of these used to surface as a raw TypeError deep in `run()`. */
const REQUIRED_PORTS = ['lifecycle', 'join', 'pipeline', 'acts', 'aloneness'] as const;

function assertRequiredPorts(deps: OrchestratorDeps): void {
  for (const name of REQUIRED_PORTS) {
    if (deps[name] == null) {
      throw new Error(`orchestrator: required port '${name}' is missing`);
    }
  }
}

/**
 * Build the meeting orchestrator. Returns `run()` (drives the machine to a terminal state)
 * and `handle(act)` (the acts.v1 entrypoint the ActsSource adapter — or a test — feeds).
 */
export function createOrchestrator(inv: Invocation, deps: OrchestratorDeps) {
  assertRequiredPorts(deps);
  const base: { connection_id: string; container_id?: string } = {
    connection_id: inv.connectionId ?? '',
    ...(inv.container_name ? { container_id: inv.container_name } : {}),
  };
  const recordingKey = `${inv.platform}/${inv.nativeMeetingId ?? inv.connectionId ?? 'session'}`;

  let cur: BotStatus = 'joining';
  /** Stamped when the join begins; a joining-state escalation is held until the gate after it. */
  let joinStartedAt: number | undefined;
  let reachedLobby = false;
  let pendingNeedsHelp: NodeJS.Timeout | undefined;
  // Set once the control plane has accepted needs_help; a later report is a no-op success.
  let needsHelpDelivered = false;
  const eventTime = (): string => deps.now?.() ?? new Date().toISOString();

  const emit = async (status: BotStatus, extra: Partial<LifecycleEvent> = {}): Promise<boolean> => {
    if (status !== cur && !canTransition(cur, status)) {
      throw new Error(`lifecycle.v1: illegal transition ${cur} → ${status}`);
    }
    cur = status;
    if (status === 'awaiting_admission') reachedLobby = true;
    if (pendingNeedsHelp && (status === 'active' || isTerminal(status))) {
      clearTimeout(pendingNeedsHelp);
      pendingNeedsHelp = undefined;
    }
    // A terminal event is the LAST thing anyone hears from this bot — if the meeting was degraded,
    // it says so here or the reason dies with the container. A reporter fault must never change the
    // exit path (P18: report, but never at the cost of the report itself).
    let degraded: Record<string, unknown> | undefined;
    let resources: LifecycleEvent['bot_resources'];
    if (isTerminal(status) && deps.resources) {
      try { resources = deps.resources(); } catch { resources = undefined; }
    }
    if (isTerminal(status) && deps.degraded) {
      try { degraded = deps.degraded(); } catch { degraded = undefined; }
    }
    const delivered = await deps.lifecycle.emit({
      ...base,
      status,
      timestamp: extra.timestamp ?? eventTime(),
      ...extra,
      ...(degraded ?? {}),
      ...(resources ? { bot_resources: resources } : {}),
    });
    return delivered !== false;
  };

  // The load-bearing FIRST emit (#530). `cur` is already `joining` (the initial state), so this
  // needs no transition guard. When the sink can report reachability we consult it; otherwise the
  // event is emitted normally and treated as reachable (self-host / test sinks have no gate).
  const emitJoining = async (extra: Partial<LifecycleEvent>): Promise<boolean> => {
    const ev: LifecycleEvent = {
      ...base,
      status: 'joining',
      timestamp: extra.timestamp ?? eventTime(),
      ...extra,
    };
    if (deps.lifecycle.emitReachable) return (await deps.lifecycle.emitReachable(ev)) === 'reachable';
    await deps.lifecycle.emit(ev);
    return true;
  };

  // The end signal: a `leave` act, host removal, or a timeout all resolve the active phase.
  // `endReason` is set synchronously with the first end signal, so an in-flight media recovery can
  // tell — without awaiting — that the active phase is already over.
  let signalEnd: ((r: CompletionReason) => void) | null = null;
  let endReason: CompletionReason | undefined;
  const ended = new Promise<CompletionReason>((res) => {
    signalEnd = (r) => { endReason ??= r; res(r); };
  });

  // The PRE-ACTIVE abort signal (Bug 2 — the waiting-room-orphan fix): a stop/SIGTERM that arrives
  // while the bot is still `joining`/`awaiting_admission` (blocked inside `deps.join.join()`, waiting
  // in the lobby) must not merely arm the force-exit watchdog and SIGKILL — that leaves the join
  // request live, so Google Meet still shows the bot "asking to join". `stop()` resolves this before
  // `active`; `run()` races the join phase against it and, on abort, WITHDRAWS (cancel the ask-to-join
  // / close the pre-join tab) before emitting terminal.
  let signalAbort: ((r: CompletionReason) => void) | null = null;
  const aborted = new Promise<CompletionReason>((res) => { signalAbort = res; });

  // acts.v1 dispatch. A `leave` command routes through `stop()` — the SAME phase-aware decision the
  // SIGTERM seam uses — so a Stop is honored NO MATTER the phase it arrives in: ACTIVE ⇒ graceful
  // leave; PRE-ACTIVE (still knocking in the lobby) ⇒ abort the join → WITHDRAW the ask-to-join
  // request (#889). Routing `leave` straight to `signalEnd` used to only end the ACTIVE phase, so a
  // lobby `leave` did nothing. reconfigure + voice acts are handled by the live pipeline adapter
  // (no-op for the machine; voice agent is DEFERRED this increment).
  async function handle(act: Act): Promise<void> {
    if (act.action === 'leave') stop('stopped');
  }

  let browserFault: { kind: BrowserFailure; timestamp: string } | undefined;
  let signalBoundedTeardown = false;
  let requestSignalBoundedTeardown: () => void = () => {};
  const signalBoundedTeardownRequested = new Promise<void>((resolve) => {
    requestSignalBoundedTeardown = resolve;
  });
  let signalBrowserFailure: () => void = () => {};
  const browserFailed = new Promise<void>((resolve) => { signalBrowserFailure = resolve; });
  let stopFailure: () => void = () => {};

  async function browserFailureResult(): Promise<MeetingResult> {
    const fault = browserFault!;
    const failure_stage = cur === 'active' ? 'active'
      : cur === 'awaiting_admission' ? 'awaiting_admission' : 'joining';
    await emit('failed', {
      failure_stage, exit_code: 1, timestamp: fault.timestamp,
      reason: `${fault.kind}: the meeting browser became unavailable; capture ended unexpectedly`,
    });
    return { exitCode: 1, status: 'failed' };
  }

  async function run(opts: RunOptions = {}): Promise<MeetingResult> {
    stopFailure = deps.join.onFailure?.((kind) => {
      if (browserFault) return;
      browserFault = { kind, timestamp: eventTime() };
      console.error(`[bot] ${kind}: meeting browser failure observed at ${browserFault.timestamp}`);
      signalBrowserFailure();
    }) ?? (() => {});
    try { return await runInner(opts); }
    finally { stopFailure(); }
  }

  async function runInner(opts: RunOptions): Promise<MeetingResult> {
    const settleWithin = async (
      operation: Promise<void>,
      budgetMs: number,
      timeoutMessage: string,
    ): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const settled = await Promise.race([
          operation.then(() => true).catch(() => true),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), budgetMs); }),
        ]);
        if (!settled) console.error(timeoutMessage);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    let teardownFailure: Error | undefined;
    const rememberTeardownFailure = (error: unknown): void => {
      if (!teardownFailure) teardownFailure = error instanceof Error ? error : new Error(String(error));
    };
    let recordingInvalidated = false;
    const invalidateRecording = (error: unknown): void => {
      if (recordingInvalidated) return;
      recordingInvalidated = true;
      try {
        // A failed or unbounded pipeline stop leaves the capture tail unknowable. Invalidate the
        // producer-side sink BEFORE close() so close cannot turn a partial recording into a
        // successful `is_final=true` marker.
        deps.recording?.abort?.(error);
      } catch (abortError) {
        console.error('[bot] recording: abort failed (stage=recording-abort code=operation_failed)');
        rememberTeardownFailure(abortError);
      }
    };
    const stopPipeline = async (): Promise<void> => {
      const budgetMs = pipelineStopBudgetMs(signalBoundedTeardown, opts.pipelineStopMs);
      const signalBudgetMs = opts.signalPipelineStopMs ?? DEFAULT_PIPELINE_STOP_MS;
      let normalTimer: ReturnType<typeof setTimeout> | undefined;
      let signalTimer: ReturnType<typeof setTimeout> | undefined;
      const operation = Promise.resolve().then(() => deps.pipeline.stop()).then(() => true).catch((error) => {
        console.error('[bot] pipeline: stop failed (stage=pipeline-stop code=operation_failed)');
        rememberTeardownFailure(error);
        invalidateRecording(error);
        return true;
      });
      const deadlines: Array<Promise<boolean>> = [
        new Promise<boolean>((resolve) => { normalTimer = setTimeout(() => resolve(false), budgetMs); }),
      ];
      // If an ordinary leave is already draining when SIGTERM arrives, shorten the live wait from
      // that moment. Snapshotting the 35s choice once would let the 20s signal watchdog win first.
      if (!signalBoundedTeardown) {
        deadlines.push(signalBoundedTeardownRequested.then(() => new Promise<boolean>((resolve) => {
          signalTimer = setTimeout(() => resolve(false), signalBudgetMs);
        })));
      }
      try {
        const settled = await Promise.race([operation, ...deadlines]);
        if (!settled) {
          const error = new Error(`pipeline stop deadline reached after ${budgetMs}ms`);
          console.error('[bot] pipeline: stop deadline reached (stage=pipeline-stop code=deadline)');
          rememberTeardownFailure(error);
          invalidateRecording(error);
        }
      } finally {
        if (normalTimer) clearTimeout(normalTimer);
        if (signalTimer) clearTimeout(signalTimer);
      }
    };
    const leavePlatform = (reason: string): Promise<void> => {
      const budgetMs = opts.platformLeaveMs ?? DEFAULT_PLATFORM_LEAVE_MS;
      return settleWithin(
        deps.join.leave(reason),
        budgetMs,
        `[bot] platform: leave exceeded ${budgetMs}ms; continuing to terminal lifecycle`,
      );
    };
    const closeRecording = async (): Promise<void> => {
      if (!deps.recording) return;
      const budgetMs = opts.recordingDrainMs ?? DEFAULT_RECORDING_DRAIN_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const drained = await Promise.race([
          Promise.resolve(deps.recording.close(recordingKey)).then(() => true).catch((e) => {
            console.error('[bot] recording: close failed (stage=recording-close code=operation_failed)');
            rememberTeardownFailure(e);
            return true;
          }),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), budgetMs); }),
        ]);
        if (!drained) {
          const error = new Error(`recording upload drain exceeded ${budgetMs}ms`);
          console.error('[bot] recording: drain deadline reached (stage=recording-close code=deadline)');
          rememberTeardownFailure(error);
        }
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    // ── reachability gate (#530, P18) — the FIRST lifecycle emit is LOAD-BEARING ──
    // The `joining` event must be sent regardless; we consult its delivery verdict. Reachable ⇒
    // ZERO added latency (the secondary channel is never probed). Primary unreachable ⇒ probe the
    // secondary (redis); BOTH down ⇒ refuse to join BEFORE any meeting navigation and terminate
    // with the dedicated infra signal — rather than proceeding toward a human meeting the bot can
    // never report about (the 2026-07-09 fresh-node signature: opaque join_failure / stuck-requested).
    const capability = inv.attributedAudioRequiredVersion === undefined ? undefined : {
      requested_version: inv.attributedAudioRequiredVersion,
      supported_version: 1,
      status: inv.attributedAudioRequiredVersion === 1 ? 'supported' as const : 'unsupported' as const,
    };
    const joiningExtra: Partial<LifecycleEvent> = {
      ...(base.container_id ? { container_id: base.container_id } : {}),
      ...(capability ? { attributed_audio_capability: capability } : {}),
    };
    const primaryReachable = await emitJoining(joiningExtra);
    if (!primaryReachable) {
      // Either-channel rule: EITHER channel up ⇒ the bot can still report ⇒ proceed. Absent probe
      // ⇒ treated as reachable (never abort on an un-probeable channel).
      const secondaryReachable = deps.reachability ? await deps.reachability.probeSecondary() : true;
      if (!secondaryReachable) {
        // BOTH control-plane channels unreachable → refuse to join. Attempt the terminal on
        // whichever channel answers (likely none — that is fine; on k8s the pod exit code carries
        // it). Use the raw sink (never-throw) and mark `cur` terminal ourselves; the emit here is
        // best-effort and must not mask the exit.
        const unreachable = ['meeting_api_callback', 'redis'];
        cur = 'failed';
        const unreachableDetail =
          `${CONTROL_PLANE_UNREACHABLE}: control plane unreachable at boot (${unreachable.join(', ')}); refused to join`;
        await deps.lifecycle.emit({
          ...base,
          status: 'failed',
          timestamp: eventTime(),
          failure_stage: 'requested',
          completion_reason: 'join_failure',
          infra_fault: CONTROL_PLANE_UNREACHABLE,
          unreachable_channels: unreachable,
          reason: unreachableDetail,
          exit_code: CONTROL_PLANE_UNREACHABLE_EXIT,
          // Ours, unambiguously — the bot never reached the meeting page because OUR control plane
          // was down. `control_plane_unreachable` is a navigation marker, so this classifies
          // `navigation_failure` → `system_fault` and lands in the gate metric where it belongs.
          ...joinEvidenceFor('error', 'requested', { reachedLobby: false }, unreachableDetail),
        }).catch(() => { /* the channel that would carry this is the one that is down */ });
        return { exitCode: CONTROL_PLANE_UNREACHABLE_EXIT, status: 'failed', completionReason: 'join_failure' };
      }
    }

    // ── join → admission ──
    // Serialize the driver's intermediate reports so lifecycle.v1 events POST in order even
    // when the driver fire-and-forgets, and SURFACE a contract-illegal transition (log) rather
    // than silently dropping it.
    let reportChain: Promise<void> = Promise.resolve();
    const report = (s: BotStatus, extra: Pick<LifecycleEvent, 'escalation_reason'> = {}): Promise<boolean> => {
      if (s === 'needs_help' && needsHelpDelivered) return Promise.resolve(true);
      // A joining-state escalation is held until the gate, so a transient early block does not reach the
      // control plane as needs_help. Held means not yet delivered (false): the caller keeps its one-shot
      // unset, and the gate timer delivers it if the bot is still pre-active.
      if (s === 'needs_help' && cur === 'joining' && joinStartedAt !== undefined) {
        const gateMs = deps.needsHelpGateMs ?? NEEDS_HELP_EARLIEST_WHILE_JOINING_MS;
        const waitMs = joinStartedAt + gateMs - Date.now();
        if (waitMs > 0) {
          pendingNeedsHelp ??= setTimeout(() => {
            pendingNeedsHelp = undefined;
            if (cur === 'joining' || cur === 'awaiting_admission') void report('needs_help', extra);
          }, waitMs);
          return Promise.resolve(false);
        }
      }
      // Resolves true only when the control plane accepted the event. A refused, rejected, or undelivered
      // event resolves false, and the caller keeps any one-shot unset so the next check retries it.
      const sent = reportChain.then(() => emit(s, extra)).then(
        (delivered) => {
          if (!delivered) console.error(`[bot] lifecycle report '${s}' not delivered`);
          if (s === 'needs_help' && delivered) needsHelpDelivered = true;
          return delivered;
        },
        () => {
          console.error(`[bot] lifecycle report '${s}' rejected`);
          return false;
        },
      );
      reportChain = sent.then(() => undefined);
      return sent;
    };
    // Subscribe to the command bus BEFORE the join race (#889). A user Stop is delivered as a `leave`
    // command on the bot's channel; when it arrives while the bot is still knocking in the lobby, the
    // orchestrator must ALREADY be listening (redis pub/sub has no backlog) — handle() then routes it
    // through stop() → the pre-active abort race → withdraw. Subscribing only AFTER admission (the old
    // placement) dropped every lobby-phase leave, so a Stop in the waiting room left the bot asking to
    // join. `unsubscribe()` is called on every exit path (pre-active + active) below.
    const unsubscribe = deps.acts.subscribe(handle);
    let outcome: JoinOutcome;
    let joinSignals: JoinSignals | undefined;
    try {
      joinStartedAt = Date.now();
      // Race the (possibly long, lobby-blocked) join against a pre-active abort. A stop/SIGTERM in the
      // waiting room resolves `aborted` → we stop waiting, WITHDRAW the join request, and terminate —
      // rather than SIGKILLing a bot that is still asking to join (the waiting-room orphan). The race
      // yields a tagged result so the abort branch narrows cleanly (no symbol-vs-JoinOutcome union).
      const raced = await Promise.race<{ aborted: false; result: JoinResult } | { aborted: true }>([
        deps.join.join(report).then((o) => ({ aborted: false as const, result: normalizeJoin(o) })),
        aborted.then(() => ({ aborted: true as const })),
        browserFailed.then(() => { throw new Error('meeting browser failed'); }),
      ]);
      if (raced.aborted) {
        stopFailure();
        // WITHDRAW before exit (Bug 2): cancel the ask-to-join / close the pre-join tab so the join
        // request is dropped — bounded + best-effort (the platform withdraw itself caps its clicks;
        // the guaranteed fallback closes the page). The bot never reached active, so the terminal is
        // `failed` (stage = the pre-active stage it was stopped in), attributed to the user stop.
        await Promise.race([
          deps.join.withdraw('stopped').catch(() => { /* best-effort */ }),
          new Promise<void>((resolve) => setTimeout(resolve, 8000)),
        ]);
        const stage = cur === 'awaiting_admission' ? 'awaiting_admission' : 'joining';
        const abortDetail = 'stopped while awaiting admission (withdrew the join request)';
        await emit('failed', {
          failure_stage: stage, completion_reason: 'stopped',
          reason: abortDetail, exit_code: 0,
          // `stopped_while_joining` → attribution `user_action`. This row shares its `failed`
          // status with real defects, and counting it as one is precisely how a raw failed-status
          // rate stops meaning anything: the user ended this run themselves.
          ...joinEvidenceFor('stopped', stage, driverSignals(deps.join), abortDetail),
        });
        unsubscribe();
        return { exitCode: 0, status: 'failed', completionReason: 'stopped' };
      }
      outcome = raced.result.outcome;
      joinSignals = raced.result.signals;
      await reportChain;   // flush in-flight reports before deciding admission
    } catch (e) {
      unsubscribe();
      if (browserFault) return browserFailureResult();
      // A raw throw out of the join (browser crash, navigation error, an unrecognised platform).
      // The driver parked its measurements before re-raising, so even this path is evidenced —
      // typically as `navigation_failure` (system_fault) off the transport marker in the message.
      const crashSignals = driverSignals(deps.join);
      const crashDetail = joiningCatchDetail(e, crashSignals?.detail);
      await emit('failed', {
        failure_stage: 'joining', completion_reason: 'join_failure', reason: crashDetail, exit_code: 1,
        ...joinEvidenceFor('error', 'joining', crashSignals, crashDetail),
      });
      return { exitCode: 1, status: 'failed', completionReason: 'join_failure' };
    }
    if (outcome !== 'admitted') {
      const reason = OUTCOME_FAIL[outcome];
      unsubscribe();
      // ALWAYS stamp a terminal reason, but only from the closed stage/code vocabulary. A driver's
      // message may contain arbitrary platform text and must not become durable meeting state.
      const reasonText = terminalDetail(reachedLobby ? 'awaiting_admission' : 'joining', rejectedJoinCode(outcome, joinSignals?.detail));
      // The stage is DERIVED from where the bot actually got to, not stamped `awaiting_admission`
      // regardless (which it used to be, and which claims a lobby the bot may never have seen). The
      // control plane re-derives it server-side anyway (FM-003), so a truthful payload simply stops
      // the two from disagreeing — and it is the field the taxonomy reads to tell a lobby expiry
      // from a bot that never got there, the exact conflation #1058 measured.
      const stage = reachedLobby ? 'awaiting_admission' : 'joining';
      await emit('failed', {
        failure_stage: stage, completion_reason: reason, reason: reasonText, exit_code: 1,
        ...joinEvidenceFor(outcome, stage, joinSignals, reasonText),
      });
      return { exitCode: 1, status: 'failed', completionReason: reason };
    }
    if (cur !== 'active') await emit('active');   // the join driver may already have reported active
    if (browserFault) { unsubscribe(); return browserFailureResult(); }

    // ── active: start the engine, wire removal + aloneness + the optional time cap (acts already subscribed) ──
    try {
      await Promise.race([
        deps.pipeline.start(),
        browserFailed.then(() => { throw new Error('meeting browser failed'); }),
      ]);
    } catch (e) {
      // Already admitted (the browser is seated in the meeting) → LEAVE before exiting, or we
      // strand a ghost participant. Best-effort; never masks the failure.
      if (browserFault) {
        // Browser loss can race a partially-started capture bridge. Detach its observer before
        // cleanup, then stop it and close recording so its empty is_final fallback reaches the
        // server before this terminal failure is emitted.
        stopFailure();
        await stopPipeline();
        await closeRecording();
        unsubscribe();
        return browserFailureResult();
      }
      stopFailure();
      await stopPipeline();
      await closeRecording();
      await leavePlatform('pipeline_start_failed');
      unsubscribe();
      await emit('failed', { failure_stage: 'active', completion_reason: 'join_failure', reason: terminalDetail('active', 'pipeline_start'), exit_code: 1 });
      return { exitCode: 1, status: 'failed', completionReason: 'join_failure' };
    }
    let stopRemoval = deps.join.onRemoval(() => signalEnd?.('evicted'));
    let stopAloneness = deps.aloneness.onAlone(() => signalEnd?.('left_alone'));
    const cap = opts.maxActiveMs && opts.maxActiveMs > 0
      ? setTimeout(() => signalEnd?.('max_bot_time_exceeded'), opts.maxActiveMs)
      : null;

    // ── remote-media recovery (TC-903) ──
    // Every remote audio track gone while participants remain means the platform cut the bot off a
    // live call. That is not silence and not an empty room, so the silence window must never be
    // what ends it: leave and rejoin the same meeting, then resume capture on the new page. The
    // lifecycle stays `active` throughout; a rejoin that is not admitted ends the run `failed`.
    const activeOver = Promise.race([ended, browserFailed]).then(() => null);
    const isActiveOver = (): boolean => endReason !== undefined || browserFault !== undefined;
    let mediaRejoins = 0;
    let rejoinFailure: Exclude<JoinOutcome, 'admitted'> | undefined;
    let recovery: Promise<void> | null = null;
    // From the media_lost leave until capture is resumed and the monitors are re-armed: the bot is
    // not in the call, so teardown withdraws (cancel any knock, close the page) instead of leaving.
    let offCall = false;
    let rejoinAbort: AbortController | null = null;
    let stopMediaWatch: () => void = () => {};
    const watchMedia = (armed: boolean): void => {
      stopMediaWatch = deps.mediaHealth?.onMediaLost(() => { recovery = recoverMedia().catch(() => {}); }, { armed }) ?? (() => {});
    };
    const recoverMedia = async (): Promise<void> => {
      if (isActiveOver()) return;
      if (mediaRejoins >= MAX_MEDIA_REJOINS) {
        console.error(`[bot] media-recovery: remote audio lost again after ${mediaRejoins} rejoin(s); staying seated, aloneness decides`);
        return;
      }
      if (deps.pipeline.canResumeAfterRejoin?.() === false) {
        console.error('[bot] media-recovery: remote audio lost but capture cannot resume after a rejoin; staying seated, aloneness decides');
        return;
      }
      mediaRejoins++;
      // A deliberate leave is not a removal, and a bot outside the call hears nothing: neither
      // monitor may take the rejoin for its verdict.
      stopRemoval();
      stopAloneness();
      console.error(`[bot] media-recovery: remote audio lost with participants present; rejoining (attempt ${mediaRejoins}/${MAX_MEDIA_REJOINS})`);
      offCall = true;
      await leavePlatform('media_lost');
      if (isActiveOver()) return;
      let outcome: JoinOutcome;
      try {
        // The join's intermediate states (lobby, admitted) are not lifecycle transitions here. An
        // end signal cancels it at the brick's next checkpoint, and teardown waits (bounded) for it
        // to stop before touching the page.
        const abort = new AbortController();
        rejoinAbort = abort;
        const joining = Promise.resolve().then(() => deps.join.join(() => {}, { signal: abort.signal })).then(normalizeJoin);
        const rejoined = await Promise.race([joining, activeOver]);
        if (rejoined === null) { abort.abort(); await joining.catch(() => undefined); return; }
        outcome = rejoined.outcome;
      } catch {
        outcome = 'error';
      }
      // A browser crash/close that lost the race to the join's rejection gets one turn to land, so
      // the run ends as the browser failure it is rather than a rejoin error.
      if (outcome === 'error') await new Promise<void>((resolve) => setTimeout(resolve, 0));
      if (isActiveOver()) return;
      if (outcome !== 'admitted') {
        rejoinFailure = outcome;
        console.error(`[bot] media-recovery: rejoin not admitted (outcome=${outcome})`);
        signalEnd?.('join_failure');
        return;
      }
      await (deps.pipeline.resumeAfterRejoin?.() ?? Promise.resolve()).catch(() => {
        console.error('[bot] media-recovery: capture resume failed (stage=capture-resume code=operation_failed)');
      });
      if (isActiveOver()) return;
      stopRemoval = deps.join.onRemoval(() => signalEnd?.('evicted'));
      stopAloneness = deps.aloneness.onAlone(() => signalEnd?.('left_alone'));
      watchMedia(true);
      offCall = false;
      rejoinAbort = null;
      console.error(`[bot] media-recovery: rejoined and resumed capture (attempt ${mediaRejoins}/${MAX_MEDIA_REJOINS})`);
    };
    watchMedia(false);

    const reason = await Promise.race([ended, browserFailed.then(() => undefined)]);

    // ── graceful teardown (best-effort; never masks the completion reason) ──
    if (cap) clearTimeout(cap);
    unsubscribe();
    stopMediaWatch();
    stopAloneness();
    stopRemoval();
    // Deliberate pipeline/browser teardown can close the page. Detach first so teardown noise
    // cannot rewrite the successful end already selected above.
    stopFailure();
    // A rejoin still in flight is cancelled and given a bounded moment to stop at a checkpoint, so
    // the pipeline stop below does not run against a page that is still navigating.
    // (Reassigned inside recoverMedia; TypeScript's narrowing cannot see that.)
    (rejoinAbort as AbortController | null)?.abort();
    if (recovery) {
      await settleWithin(recovery, rejoinCancelBudgetMs(signalBoundedTeardown, opts.rejoinCancelMs, opts.signalRejoinCancelMs),
        '[bot] media-recovery: cancelled rejoin did not settle in time; continuing teardown');
    }
    await stopPipeline();
    await closeRecording();
    if (browserFault) return browserFailureResult();
    // Bound the leave: a hung platform leave (e.g. a slow Zoom web-client teardown) must not stall
    // the disposable worker past its SIGKILL grace — that would cut off the recording-master
    // assembly + the `completed` callback flush. Best-effort and capped to preserve watchdog slack.
    // Off the call (mid-rejoin, or not re-admitted) there is nothing to leave: withdraw any pending
    // ask-to-join and close the page, exactly as a pre-active abort does.
    if (offCall) {
      await settleWithin(deps.join.withdraw(reason!), opts.platformLeaveMs ?? DEFAULT_PLATFORM_LEAVE_MS,
        '[bot] platform: withdraw exceeded budget; continuing to terminal lifecycle');
    } else {
      await leavePlatform(reason!);
    }

    if (rejoinFailure) {
      // Cut off from a live meeting and not let back in: the bot did not finish its job.
      // Labelled like a first join's verdict (denial / lobby timeout / error); the reason code and
      // stage say it was the rejoin.
      const rejoinDetail = terminalDetail('active', `rejoin_${rejoinFailure}`);
      const completion = OUTCOME_FAIL[rejoinFailure];
      console.error(`[bot] orchestrator: ${rejoinDetail}`);
      await emit('failed', {
        failure_stage: 'active', completion_reason: completion, reason: rejoinDetail, exit_code: 1,
      });
      return { exitCode: 1, status: 'failed', completionReason: completion };
    }

    if (teardownFailure) {
      const failureReason = 'recording/capture teardown failed (stage=teardown code=operation_failed)';
      console.error(`[bot] orchestrator: ${failureReason}`);
      await emit('failed', {
        failure_stage: 'active', completion_reason: 'join_failure', reason: failureReason, exit_code: 1,
      });
      return { exitCode: 1, status: 'failed', completionReason: 'join_failure' };
    }

    console.error(`[bot] orchestrator: emitting completed (reason=${reason}, from=${cur})`);
    try {
      await emit('completed', { completion_reason: reason, exit_code: 0 });
      console.error('[bot] orchestrator: completed emitted + flushed');
    } catch (e) {
      console.error('[bot] orchestrator: completed emit failed');
      throw e;
    }
    return { exitCode: 0, status: 'completed', completionReason: reason };
  }

  /** Trigger a graceful end — wired to SIGTERM/SIGINT at the composition root so the worker is
   *  disposable (P7). If the bot is already `active`, this ends the active phase (leave → flush →
   *  completed). If it is still PRE-ACTIVE (`joining`/`awaiting_admission`, blocked in the lobby),
   *  it instead aborts the join so `run()` WITHDRAWS the waiting-room request rather than being
   *  SIGKILLed into a lobby orphan (Bug 2). After the run ended both are no-ops (resolvers fired). */
  function stop(reason: CompletionReason = 'stopped', fromSignal = false): void {
    if (fromSignal) {
      signalBoundedTeardown = true;
      requestSignalBoundedTeardown();
    }
    if (cur === 'active') {
      signalEnd?.(reason);
    } else {
      // Pre-active: unblock the lobby wait so run() can withdraw + terminate. (Idempotent: a promise
      // resolver only fires once, and once active this branch is never taken.)
      signalAbort?.(reason);
    }
  }

  return { run, handle, stop };
}
