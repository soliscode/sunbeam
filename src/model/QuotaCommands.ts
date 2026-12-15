/**
 * #252: runs the quota commands of harnesses whose agents do not report quota over ACP (Antigravity:
 * `agy usage --json`) and hands the snapshots to `QuotaTracker`. When (user decisions on #252): once when the
 * harness's command becomes known (startup, after the local CLI is detected), after every turn of one of its
 * top-level sessions, and on the Quota panel's Refresh. ACP wins: no run while a connected session of the harness
 * advertises the ACP `quota` capability.
 *
 * At most one run per harness at a time. Runs that are not forced keep a minimum gap: one asked for sooner runs when
 * the gap ends (one trailing run, so the last turn's usage is still read). Runs only in a trusted workspace. A failed
 * run is logged and keeps the last snapshot.
 */
import { type QuotaCommand, parseQuotaOutput } from '../harness/quotaCommand';
import { type Disposable } from '../util/emitter';
import { errorMessage, type Logger } from '../util/logger';
import { type SessionStore } from './SessionStore';
import { type QuotaSnapshot } from './types';

/** Minimum time between two runs of one harness's command that are not forced (Refresh is). */
export const QUOTA_COMMAND_MIN_GAP_MS = 60_000;

export interface QuotaCommandHarness {
  id: string;
  displayName: string;
  quotaCommand?: QuotaCommand | undefined;
  disabled?: boolean | undefined;
}

export interface QuotaCommandsDeps {
  store: SessionStore;
  /** The harness definitions (registry). */
  harnesses(): readonly QuotaCommandHarness[];
  trusted(): boolean;
  /** Runs the command; resolves with its standard output. */
  run(cmd: QuotaCommand): Promise<string>;
  /** Receives every snapshot (`QuotaTracker.setHarnessSnapshot`). */
  publish(harnessId: string, snapshot: QuotaSnapshot): void;
  log: Logger;
  now?: () => number;
  minGapMs?: number;
  /** Integration tests: off until a test turns it on (the developer's real CLI must not run). */
  testMode?: boolean | undefined;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

interface HarnessState {
  /** The command the state is for; a changed command (another path) starts over. */
  key: string;
  running?: Promise<boolean> | undefined;
  /** Epoch ms the last run started. */
  lastRun?: number | undefined;
  /** A trailing run waits for the gap to end. */
  timer?: unknown;
}

function commandKey(cmd: QuotaCommand): string {
  return JSON.stringify([cmd.command, cmd.args, cmd.parser]);
}

export class QuotaCommands implements Disposable {
  private readonly states = new Map<string, HarnessState>();
  /** The last turn end seen per top-level session (as `SessionService.noteTurn`). */
  private readonly turnEnds = new Map<string, string>();
  private readonly disposables: Disposable[] = [];
  private disposed = false;
  private enabled: boolean;
  private readonly now: () => number;
  private readonly minGapMs: number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly deps: QuotaCommandsDeps) {
    this.enabled = deps.testMode !== true;
    this.now = deps.now ?? Date.now;
    this.minGapMs = deps.minGapMs ?? QUOTA_COMMAND_MIN_GAP_MS;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer =
      deps.clearTimer ??
      ((h) => {
        clearTimeout(h as ReturnType<typeof setTimeout>);
      });
    for (const s of deps.store.topLevel())
      if (s.lastTurnEndedAt) this.turnEnds.set(s.id, s.lastTurnEndedAt);
    this.disposables.push(
      deps.store.onDidChangeSession((c) => {
        if (c.keys.includes('state')) this.noteTurn(c.sessionId);
      }),
    );
    this.harnessesChanged();
  }

  /** Harnesses whose quota comes from a command now: enabled, with a command, and no ACP quota session. */
  harnessIds(): string[] {
    if (!this.enabled) return [];
    return this.deps
      .harnesses()
      .filter((h) => this.command(h.id) !== undefined)
      .map((h) => h.id);
  }

  /**
   * The harness definitions changed (startup, local CLI detection, settings, trust): a harness whose command is new
   * gets its first run; state of harnesses without one is dropped.
   */
  harnessesChanged(): void {
    const seen = new Set<string>();
    for (const h of this.enabled ? this.deps.harnesses() : []) {
      if (!h.quotaCommand || h.disabled) continue;
      seen.add(h.id);
      const key = commandKey(h.quotaCommand);
      const state = this.states.get(h.id);
      if (state?.key === key) continue;
      this.drop(h.id);
      this.states.set(h.id, { key });
      void this.refresh(h.id);
    }
    for (const id of [...this.states.keys()]) if (!seen.has(id)) this.drop(id);
  }

  /**
   * Runs the harness's command now (`force`: the Refresh button, no gap) or when the gap allows. Resolves with
   * whether a snapshot arrived; false when the harness has no command now, a trailing run was scheduled, or the run
   * failed.
   */
  async refresh(harnessId: string, force = false): Promise<boolean> {
    const cmd = this.command(harnessId);
    const state = this.states.get(harnessId);
    if (!cmd || !state || this.disposed || !this.enabled) return false;
    if (!this.deps.trusted()) return false;
    if (state.running) return state.running;
    const wait =
      state.lastRun === undefined || force ? 0 : state.lastRun + this.minGapMs - this.now();
    if (wait > 0) {
      if (state.timer === undefined)
        state.timer = this.setTimer(() => {
          state.timer = undefined;
          void this.refresh(harnessId);
        }, wait);
      return false;
    }
    if (state.timer !== undefined) {
      this.clearTimer(state.timer);
      state.timer = undefined;
    }
    state.lastRun = this.now();
    const running = this.runOnce(harnessId, cmd).finally(() => {
      state.running = undefined;
    });
    state.running = running;
    return running;
  }

  /** Integration tests: quota commands run only while a test has them on; turning them on starts over. */
  setEnabledForTests(on: boolean): void {
    this.enabled = on;
    for (const id of [...this.states.keys()]) this.drop(id);
    this.harnessesChanged();
  }

  private async runOnce(harnessId: string, cmd: QuotaCommand): Promise<boolean> {
    const name = this.deps.harnesses().find((h) => h.id === harnessId)?.displayName ?? harnessId;
    let output: string;
    try {
      output = await this.deps.run(cmd);
    } catch (err) {
      this.deps.log.warn(`${name} quota: the quota command failed: ${errorMessage(err)}`);
      return false;
    }
    if (this.disposed || this.command(harnessId) === undefined) return false;
    const snapshot = parseQuotaOutput(cmd, output, this.deps.log, this.now());
    if (snapshot.malformed) return false;
    this.deps.publish(harnessId, snapshot);
    return true;
  }

  /** The harness's command while it should run: enabled, and no connected session reports ACP quota. */
  private command(harnessId: string): QuotaCommand | undefined {
    const h = this.deps.harnesses().find((d) => d.id === harnessId);
    if (!h?.quotaCommand || h.disabled) return undefined;
    const acp = this.deps.store
      .topLevel()
      .some((s) => s.record.harnessId === harnessId && s.connected && s.capabilities?.quota);
    return acp ? undefined : h.quotaCommand;
  }

  /** A turn of a top-level session ended: refresh its harness's quota. */
  private noteTurn(sessionId: string): void {
    const node = this.deps.store.getSession(sessionId);
    const ended = node?.lastTurnEndedAt;
    if (!node || !ended || this.turnEnds.get(sessionId) === ended) return;
    this.turnEnds.set(sessionId, ended);
    if (this.states.has(node.record.harnessId)) void this.refresh(node.record.harnessId);
  }

  private drop(harnessId: string): void {
    const state = this.states.get(harnessId);
    if (state?.timer !== undefined) this.clearTimer(state.timer);
    this.states.delete(harnessId);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of [...this.states.keys()]) this.drop(id);
    for (const d of this.disposables) d.dispose();
  }
}
