/**
 * Hidden tool calls (#81): each run of consecutive tool calls folds into one line, the tool running now while
 * one runs, else a count. Pure, so the webview and unit tests share it.
 */

/** One chat item, as far as grouping needs it. */
export interface ToolRow {
  id: string;
  kind: string;
  /** Tool calls: their ACP status. */
  status?: string | undefined;
  /** Tool calls: their title. */
  title?: string | undefined;
}

export interface ToolGroup {
  /** The run's tool calls, in order. */
  ids: string[];
  /** The title of the tool running now; absent when none runs. */
  running?: string | undefined;
  total: number;
  failed: number;
}

/** Splits the items into runs of consecutive tool calls; any other item ends a run. */
export function toolGroups(rows: readonly ToolRow[]): ToolGroup[] {
  const groups: ToolGroup[] = [];
  let run: ToolRow[] = [];
  const close = () => {
    if (run.length) groups.push(group(run));
    run = [];
  };
  for (const row of rows) {
    if (row.kind === 'tool') run.push(row);
    else close();
  }
  close();
  return groups;
}

function group(run: ToolRow[]): ToolGroup {
  // The newest one in progress; else the newest one about to start (e.g. waiting for permission).
  const running =
    run.findLast((r) => r.status === 'in_progress') ?? run.findLast((r) => r.status === 'pending');
  return {
    ids: run.map((r) => r.id),
    running: running ? running.title || 'Tool call' : undefined,
    total: run.length,
    failed: run.filter((r) => r.status === 'failed').length,
  };
}

/** "5 tool calls, 1 failure". */
export function groupSummary(g: Pick<ToolGroup, 'total' | 'failed'>): string {
  const calls = `${g.total} tool call${g.total === 1 ? '' : 's'}`;
  return g.failed ? `${calls}, ${g.failed} failure${g.failed === 1 ? '' : 's'}` : calls;
}

/** Hidden mode shows failed tool calls as cards; the rest are folded into the group's line. */
function staysVisible(status: string | undefined): boolean {
  return status === 'failed';
}

/**
 * A group's open state (#118): the state stored under its first tool call, else under another of its tool calls
 * (open winning), else undefined (never toggled). The caller stores it under all of the run's tool calls, so it
 * survives the run's first tool call changing: the oldest transcript items are trimmed, or runs merge.
 */
export function groupState(
  ids: readonly string[],
  stateOf: (id: string) => boolean | undefined,
): boolean | undefined {
  const own = stateOf(ids[0] ?? '');
  if (own !== undefined) return own;
  const states = ids.map(stateOf);
  return states.includes(true) ? true : states.includes(false) ? false : undefined;
}

/**
 * The tool calls hidden behind their group's line: all but failed ones, except in an expanded group (#118), which
 * shows all of its cards. `expanded` is asked by the group's first tool call id.
 */
export function foldedIds(
  groups: readonly ToolGroup[],
  rows: ReadonlyMap<string, ToolRow>,
  expanded: (firstId: string) => boolean,
): Set<string> {
  const folded = new Set<string>();
  for (const g of groups) {
    if (expanded(g.ids[0] ?? '')) continue;
    for (const id of g.ids) if (!staysVisible(rows.get(id)?.status)) folded.add(id);
  }
  return folded;
}

/**
 * A key on a group line (#118), as on a native button: Enter toggles on keydown, Space on keyup, and a held key
 * (auto-repeat) toggles only once. `consume`: the key is the line's (Space must not scroll the list) but does
 * nothing now.
 */
export function groupKeyAction(
  type: string,
  key: string,
  repeat: boolean,
): 'toggle' | 'consume' | 'ignore' {
  if (key !== 'Enter' && key !== ' ') return 'ignore';
  if (key === 'Enter') return type === 'keydown' && !repeat ? 'toggle' : 'consume';
  return type === 'keyup' ? 'toggle' : 'consume';
}
