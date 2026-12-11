/**
 * The `delegation` tools of the built-in Sunbeam MCP server (#29): a session hands a task to another configured
 * harness and gets the outcome back. Rules (decisions on #29):
 * - Any configured harness, without an extra launch confirmation: the delegate's own permission requests are
 *   surfaced to the user like any session's.
 * - Depth 1: a delegate gets no delegation tools, and the port refuses a delegate caller as well.
 * - A turn is waited for a bounded time (`sunbeam.delegation.waitSeconds`, 45 s by default, below common MCP
 *   client timeouts); a turn still running then is collected with `get_delegate_result`.
 * - A caller sees and drives only its own delegates.
 */
import { type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type DelegateTurnResult } from '../../model/DelegateSessions';
import { errorMessage } from '../../util/logger';
import { json, toolError } from '../toolResults';
import { type DelegateSummary, type DelegationBinding } from './delegationControl';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
/** Starts or drives another agent, which may change files (with the user's permission). */
const AGENT = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
const STOP = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

/** Waits up to `ms` for a turn; undefined when it still runs. */
async function waitFor(
  done: Promise<DelegateTurnResult>,
  ms: number,
): Promise<DelegateTurnResult | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, ms);
  });
  try {
    return await Promise.race([done, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function turnResult(r: DelegateTurnResult) {
  return json({
    delegateId: r.delegateId,
    state: r.state,
    ...(r.reply !== undefined ? { reply: r.reply } : {}),
    ...(r.stopReason ? { stopReason: r.stopReason } : {}),
    ...(r.error ? { error: r.error } : {}),
    changedFiles: r.changedFiles,
    ...(r.cost ? { cost: r.cost } : {}),
    durationMs: r.durationMs,
  });
}

function stillRunning(delegateId: string) {
  return json({
    delegateId,
    state: 'running',
    message:
      'The delegate is still working. Call get_delegate_result with this delegateId to wait for its answer.',
  });
}

function delegateSummary(d: DelegateSummary) {
  return {
    delegateId: d.id,
    title: d.title,
    agent: d.harnessId,
    agentName: d.harness,
    cwd: d.cwd,
    ...(d.turnState ? { lastTurn: d.turnState } : {}),
    running: d.connected,
    ...(d.worktree ? { worktree: d.worktree } : {}),
  };
}

/** A default title: the prompt's first line, shortened. */
function titleFrom(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line || 'Delegated task';
}

/** Registers the delegation tools on `server`. */
export function registerDelegationTools(server: McpServer, b: DelegationBinding): void {
  const { port } = b;

  /** The calling session, or a tool error when it cannot delegate. */
  const callerOrError = (): { id: string } | { error: ReturnType<typeof toolError> } => {
    const id = b.caller();
    if (!id) return { error: toolError('This session is still starting. Try again in a moment.') };
    if (port.isDelegate(id))
      return { error: toolError('A delegate cannot delegate further (nesting depth is 1).') };
    return { id };
  };

  /** The caller's delegate `delegateId`, or a tool error. */
  const ownDelegate = (
    callerId: string,
    delegateId: string,
  ): { d: DelegateSummary } | { error: ReturnType<typeof toolError> } => {
    const d = port.delegates(callerId).find((x) => x.id === delegateId);
    return d
      ? { d }
      : {
          error: toolError(
            `No delegate ${delegateId} of this session. list_agents shows this session's delegates.`,
          ),
        };
  };

  const overCap = (callerId: string) => {
    const max = port.maxRunning();
    return max > 0 && port.runningFor(callerId) >= max
      ? toolError(
          `This session already has ${max} delegate turn(s) running (sunbeam.delegation.maxRunning). ` +
            'Wait for one with get_delegate_result, or end one with end_delegate.',
        )
      : undefined;
  };

  server.registerTool(
    'list_agents',
    {
      title: 'List agents',
      description:
        'The agents (harnesses) this session can delegate a task to with `delegate`, with their start presets, ' +
        "and this session's delegates. `keepsDelegateAlive`: the agent cannot resume a session, so its delegate " +
        'keeps running between turns (null: not known yet).',
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    () => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      return json({
        agents: port.agents().map((a) => ({
          id: a.id,
          name: a.name,
          presets: a.presets,
          keepsDelegateAlive: a.keepsDelegateAlive ?? null,
        })),
        delegates: port.delegates(caller.id).map(delegateSummary),
      });
    },
  );

  server.registerTool(
    'delegate',
    {
      title: 'Delegate a task',
      description:
        'Hands a task to another agent: starts a new session of that agent (shown to the user under this one) and ' +
        'sends it `prompt`. Waits a while for the answer; if the agent is still working then, returns ' +
        "`state: running` with the delegateId: call get_delegate_result to wait again. The result has the agent's " +
        'answer, stop reason, the files it changed (relative to its folder), cost and duration. It works in this ' +
        "session's folder unless `worktree` is true (a new git worktree and branch off this session's branch). The " +
        "user answers the delegate's permission requests. Send follow-ups with `continue`.",
      inputSchema: z.object({
        agent: z.string().describe('Agent (harness) id from list_agents.'),
        prompt: z
          .string()
          .min(1)
          .describe('The task, self-contained: the delegate sees nothing else.'),
        preset: z.string().optional().describe('A start preset id of the agent (list_agents).'),
        title: z
          .string()
          .optional()
          .describe('Title shown to the user. Default: the first line of the prompt.'),
        worktree: z
          .boolean()
          .optional()
          .describe(
            "Work in a new git worktree and branch off this session's branch. Default false.",
          ),
      }),
      annotations: AGENT,
    },
    async ({ agent, prompt, preset, title, worktree }) => {
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const choice = port.agents().find((a) => a.id === agent);
      if (!choice) return toolError(`Unknown agent "${agent}". list_agents shows the agents.`);
      if (preset !== undefined && !choice.presets.some((p) => p.id === preset))
        return toolError(`Agent "${agent}" has no start preset "${preset}".`);
      const capped = overCap(caller.id);
      if (capped) return capped;
      let started: Awaited<ReturnType<typeof port.start>>;
      try {
        started = await port.start(caller.id, {
          harnessId: agent,
          presetId: preset,
          prompt,
          title: `${title?.trim() || titleFrom(prompt)} · ${choice.name}`,
          worktree: worktree ?? false,
        });
      } catch (err) {
        return toolError(`The delegate could not start: ${errorMessage(err)}`);
      }
      const result = await waitFor(started.done, b.waitMs());
      return result ? turnResult(result) : stillRunning(started.delegateId);
    },
  );

  server.registerTool(
    'continue',
    {
      title: 'Continue a delegate',
      description:
        "Sends a follow-up prompt to one of this session's delegates (it keeps its conversation) and waits for the " +
        'answer like `delegate`. Fails while a turn of that delegate is still running.',
      inputSchema: z.object({
        delegateId: z.string().describe('From delegate or list_agents.'),
        prompt: z.string().min(1),
      }),
      annotations: AGENT,
    },
    async ({ delegateId: given, prompt }) => {
      const delegateId = port.currentId(given);
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      if (port.running(delegateId))
        return toolError(
          'A turn of this delegate is still running. Wait for it with get_delegate_result.',
        );
      const capped = overCap(caller.id);
      if (capped) return capped;
      let done: Promise<DelegateTurnResult>;
      try {
        done = port.continue(delegateId, prompt);
      } catch (err) {
        return toolError(errorMessage(err));
      }
      const result = await waitFor(done, b.waitMs());
      // A delegate that never ran a prompt is started fresh under a new id (#152): report the one it has now.
      return result ? turnResult(result) : stillRunning(port.currentId(delegateId));
    },
  );

  server.registerTool(
    'get_delegate_result',
    {
      title: 'Get a delegate result',
      description:
        "The outcome of a delegate's last turn. Waits a while if the turn is still running; `state: running` " +
        'means call again.',
      inputSchema: z.object({ delegateId: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ delegateId: given }) => {
      const delegateId = port.currentId(given);
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      const running = port.running(delegateId);
      if (running) {
        const result = await waitFor(running, b.waitMs());
        return result ? turnResult(result) : stillRunning(port.currentId(delegateId));
      }
      const last = port.lastResult(delegateId);
      if (last) return turnResult(last);
      const state = own.d.turnState;
      if (!state) return toolError('This delegate has not run a turn yet.');
      return json({
        delegateId,
        state,
        message:
          state === 'interrupted'
            ? 'A window reload interrupted the turn. Send it again with continue.'
            : 'The answer is no longer available (the window was reloaded). Ask again with continue.',
      });
    },
  );

  server.registerTool(
    'end_delegate',
    {
      title: 'End a delegate',
      description:
        "Ends one of this session's delegates: cancels a running turn and stops its agent process. The delegate " +
        'stays listed (the user can still read its chat); continue resumes it where the agent supports it.',
      inputSchema: z.object({ delegateId: z.string() }),
      annotations: STOP,
    },
    async ({ delegateId: given }) => {
      const delegateId = port.currentId(given);
      const caller = callerOrError();
      if ('error' in caller) return caller.error;
      const own = ownDelegate(caller.id, delegateId);
      if ('error' in own) return own.error;
      try {
        await port.end(delegateId);
      } catch (err) {
        return toolError(`Ending the delegate failed: ${errorMessage(err)}`);
      }
      return json({ ok: true, delegateId, message: 'The delegate was ended.' });
    },
  );
}
