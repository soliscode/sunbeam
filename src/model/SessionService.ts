import { type AcpConnection } from '../acp/AcpConnection';
import { type PromptBlock, type PromptResult, type SessionSetupResult } from '../acp/types';
import { type Disposable } from '../util/emitter';
import { errorMessage, type Logger } from '../util/logger';
import { createAdapter } from './adapters/adapters';
import { normalizeConfigOptions } from './adapters/common';
import { LEGACY_MODE_OPTION_ID } from './config';
import { type RecordPersistence, type TranscriptCache } from './persistence';
import { type SessionStore } from './SessionStore';
import { type SessionLive, type SessionRecord } from './types';

/** The part of `ConnectionManager` the service needs (keeps this module VS Code-free and testable). */
interface ConnectionProvider {
  connect(harnessId: string, sessionCwd: string): Promise<AcpConnection>;
}

/**
 * Records where a session starts (overview §7): the current branch (`baseRef`) and HEAD (`startCommit`) of
 * its cwd. Implemented by `git/`; the model only knows this port.
 */
/** A file or selection attached to a prompt. */
export interface PromptAttachment {
  /** `file:` URI. */
  uri: string;
  /** Display name (relative path, or `file.ts:10-20` for a selection). */
  name: string;
  /** Selection text (embedded context); omitted for a file reference. */
  text?: string | undefined;
}

export interface BaseRefSource {
  capture(cwd: string): Promise<{ baseRef?: string; startCommit?: string }>;
}

export interface SessionServiceOptions {
  store: SessionStore;
  connections: ConnectionProvider;
  records: RecordPersistence;
  transcripts?: TranscriptCache | undefined;
  /** Records base branch and start commit at session creation (phase 5 `GitService`). */
  baseRefs?: BaseRefSource | undefined;
  logger: Logger;
  now?: (() => Date) | undefined;
}

/**
 * Feeds the `SessionStore` from ACP connections and performs session actions on behalf of the UI. Views read
 * from the store and call this service; they never talk to connections directly.
 */
export class SessionService {
  private readonly connections = new Map<string, AcpConnection>();
  private readonly subscriptions = new Map<string, Disposable[]>();
  private readonly disposables: Disposable[] = [];
  private readonly now: () => Date;
  private promptSeq = 0;

  constructor(private readonly options: SessionServiceOptions) {
    this.now = options.now ?? (() => new Date());
    const { store, records, transcripts } = options;
    this.disposables.push(
      store.onDidChangeRecord((r) => {
        records.upsert(r);
      }),
      store.onDidChangeSession((c) => {
        const node = store.getSession(c.sessionId);
        if (node && transcripts && c.keys.includes('transcript'))
          transcripts.schedule(node.id, node.transcript);
      }),
    );
  }

  get store(): SessionStore {
    return this.options.store;
  }

  /**
   * Launches the harness, creates a session in `cwd` and starts tracking it. `origin` overrides what git
   * capture records (a new worktree's base is its source branch, not its own branch).
   */
  async startSession(
    harnessId: string,
    cwd: string,
    additionalDirectories: string[] = [],
    origin: Pick<
      SessionRecord,
      'baseRef' | 'startCommit' | 'createdWorktree' | 'createdBranch' | 'worktreeRepo'
    > = {},
  ): Promise<SessionLive> {
    const connection = await this.options.connections.connect(harnessId, cwd);
    let setup: SessionSetupResult;
    try {
      setup = await connection.newSession({ cwd, additionalDirectories });
    } catch (err) {
      await connection.shutdown();
      throw err;
    }
    const at = this.now().toISOString();
    const base =
      origin.baseRef !== undefined
        ? {}
        : ((await this.options.baseRefs?.capture(cwd).catch(() => undefined)) ?? {});
    const record: SessionRecord = {
      id: setup.sessionId,
      harnessId,
      cwd,
      additionalDirectories,
      ...base,
      ...Object.fromEntries(Object.entries(origin).filter(([, v]) => v !== undefined)),
      pinned: false,
      archived: false,
      createdAt: at,
      lastSeenAt: at,
    };
    this.options.records.upsert(record);
    const node = this.options.store.addSession(record, {
      protocolVersion: connection.protocolVersion,
      agentInfo: connection.agentInfo,
      capabilities: {
        close: connection.capabilities.closeSession,
        delete: connection.capabilities.deleteSession,
      },
      connected: true,
    });
    this.attach(connection, setup);
    return node;
  }

  /** Starts feeding updates of `setup.sessionId` (and its subagents) from `connection` into the store. */
  attach(connection: AcpConnection, setup: SessionSetupResult): void {
    const { store, logger } = this.options;
    const id = setup.sessionId;
    const adapter = createAdapter(connection.protocolVersion, logger);
    this.connections.set(id, connection);
    store.apply(id, adapter.adaptSetup(setup));
    const subs: Disposable[] = [
      connection.onSessionUpdate((e) => {
        // Updates arrive under the id of the session they belong to (a child's under the child id).
        if (store.rootOf(e.sessionId)?.id === id || e.sessionId === id)
          store.apply(e.sessionId, adapter.adapt(e.update));
      }),
      connection.onDidWriteFile((e) => {
        store.recordFileWrite(e.sessionId, e.path);
      }),
      // v1 client terminals (`terminal/create`): stream their output into the chat.
      connection.onTerminalOutput((e) => {
        if (store.rootOf(e.sessionId)?.id === id)
          store.terminalOutput(e.sessionId, e.terminalId, e.chunk);
      }),
      connection.onTerminalExit((e) => {
        if (store.rootOf(e.sessionId)?.id === id)
          store.terminalExit(e.sessionId, e.terminalId, { exitCode: e.exitCode, signal: e.signal });
      }),
      connection.onDisconnected((e) => {
        logger.info(`Session ${id} disconnected: ${e.reason}`);
        store.setConnected(id, false);
        this.detach(id);
      }),
    ];
    this.subscriptions.set(id, subs);
  }

  private detach(id: string): void {
    for (const s of this.subscriptions.get(id) ?? []) s.dispose();
    this.subscriptions.delete(id);
    this.connections.delete(id);
  }

  private connectionFor(id: string): AcpConnection {
    const root = this.options.store.rootOf(id);
    const connection = root && this.connections.get(root.id);
    if (!connection?.isConnected) throw new Error(`Session ${id} is not connected`);
    return connection;
  }

  private requireTopLevel(id: string, action: string): SessionLive {
    const node = this.options.store.get(id);
    if (!node) throw new Error(`Unknown session ${id}`);
    if (node.kind !== 'session') throw new Error(`${action} is not allowed for subagent ${id}`);
    return node;
  }

  /**
   * Sends a prompt. Attachments become `resource_link` blocks (baseline in ACP), or embedded `resource`
   * blocks when they carry text and the agent advertises `embeddedContext`; otherwise their text is
   * appended to the prompt as a fenced block.
   */
  async prompt(
    id: string,
    text: string,
    attachments: PromptAttachment[] = [],
  ): Promise<PromptResult> {
    this.requireTopLevel(id, 'Prompting');
    const connection = this.connectionFor(id);
    const { store } = this.options;
    const embedded = connection.capabilities.promptEmbeddedContext;
    const blocks: PromptBlock[] = [];
    let body = text;
    for (const a of attachments) {
      if (a.text === undefined) {
        blocks.push({ type: 'resource_link', uri: a.uri, name: a.name });
      } else if (embedded) {
        blocks.push({ type: 'resource', resource: { uri: a.uri, text: a.text } });
      } else {
        body += `\n\n${a.name}:\n\`\`\`\n${a.text}\n\`\`\``;
      }
    }
    const input: PromptBlock[] = [{ type: 'text', text: body }, ...blocks];
    store.setPromptInFlight(id, true);
    if (connection.protocolVersion === 1) {
      // v1 agents do not echo the prompt during a live turn; v2 reports it as a `user_message` upsert.
      store.apply(id, [
        {
          type: 'MessageUpsert',
          role: 'user',
          messageId: `local-${++this.promptSeq}`,
          text: body,
          ...(blocks.length ? { attachments: blocks } : {}),
        },
      ]);
    }
    try {
      const result = await connection.prompt(id, attachments.length ? input : text);
      // v2 turn ends arrive as idle state_updates; v1 ends with the prompt response.
      if (connection.protocolVersion === 1) store.recordTurnEnd(id, result.stopReason);
      return result;
    } catch (err) {
      if (connection.protocolVersion === 1 && connection.isConnected)
        store.recordTurnEnd(id, 'error', errorMessage(err));
      throw err;
    } finally {
      store.setPromptInFlight(id, false);
    }
  }

  /** `session/cancel`: top-level sessions, and subagents that advertise `capabilities.cancel`. */
  async cancel(id: string): Promise<void> {
    const node = this.options.store.get(id);
    if (!node) throw new Error(`Unknown session ${id}`);
    if (node.kind === 'subagent' && !node.canCancel)
      throw new Error(`Subagent ${id} cannot be cancelled`);
    await this.connectionFor(id).cancel(id);
  }

  /** Changes a config option (or a legacy mode); the response replaces the full option set. Refused for subagents. */
  async setConfig(id: string, optionId: string, value: string | boolean): Promise<void> {
    this.requireTopLevel(id, 'Changing settings');
    const connection = this.connectionFor(id);
    const { store, logger } = this.options;
    if (optionId === LEGACY_MODE_OPTION_ID) {
      await connection.setMode(id, String(value));
      store.apply(id, [{ type: 'ModeChanged', modeId: String(value) }]);
      return;
    }
    const options = await connection.setConfigOption(id, optionId, value);
    if (options)
      store.apply(id, [
        { type: 'ConfigOptionsReplaced', options: normalizeConfigOptions(options, logger) },
      ]);
  }

  rename(id: string, title: string | undefined): void {
    this.requireTopLevel(id, 'Renaming');
    this.options.store.updateRecord(id, { titleOverride: title?.trim() || undefined });
  }

  setPinned(id: string, pinned: boolean): void {
    this.requireTopLevel(id, 'Pinning');
    this.options.store.updateRecord(id, { pinned });
  }

  /** Archiving closes the session's connection first (phase 7); callers confirm when it is running. */
  async setArchived(id: string, archived: boolean): Promise<void> {
    const node = this.requireTopLevel(id, 'Archiving');
    if (archived && node.connected) await this.close(id);
    this.options.store.updateRecord(id, { archived });
  }

  /** Moves a session to a custom group (`undefined` = no group). */
  setGroup(id: string, group: string | undefined): void {
    this.requireTopLevel(id, 'Grouping');
    this.options.store.updateRecord(id, { group: group?.trim() || undefined });
  }

  /** Forgets the worktree a session created, after cleanup removed it. */
  forgetWorktree(id: string): void {
    this.requireTopLevel(id, 'Worktree cleanup');
    this.options.store.updateRecord(id, {
      createdWorktree: undefined,
      createdBranch: undefined,
      worktreeRepo: undefined,
    });
  }

  /** The user viewed the session's latest result (chat tab visible after the turn ended, §6.4). */
  markViewed(id: string): void {
    this.options.store.markViewed(id);
  }

  /** `session/close` (when supported) and stop the agent process. The record stays (persisted). */
  async close(id: string): Promise<void> {
    const node = this.requireTopLevel(id, 'Closing');
    const connection = this.connections.get(id);
    await connection?.shutdown();
    this.options.store.setConnected(id, false);
    this.options.records.upsert(node.record);
  }

  /**
   * `session/delete` (agent must support it): removes the session from the agent's history, stops its process
   * and forgets the session locally (record and transcript cache). Irreversible — callers confirm first.
   */
  async delete(id: string): Promise<void> {
    const node = this.requireTopLevel(id, 'Deleting');
    if (!node.capabilities?.delete)
      throw new Error('This agent does not support deleting sessions');
    const connection = this.connectionFor(id);
    await connection.deleteSession(id);
    await connection.shutdown();
    this.detach(id);
    this.options.store.removeSession(id);
    this.options.records.remove(id);
    await this.options.transcripts?.remove(id);
  }

  async dispose(): Promise<void> {
    for (const d of this.disposables) d.dispose();
    for (const id of [...this.subscriptions.keys()]) this.detach(id);
    await this.options.records.flush();
    await this.options.transcripts?.flush();
  }
}
