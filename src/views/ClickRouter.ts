/**
 * Double-click detection for tree rows (overview D4): a TreeItem's command fires on every click, so two
 * clicks on the same id within `doubleClickMs` count as a double click. Single clicks only select (handled
 * by the TreeView's selection event), so the router reports double clicks only.
 */
export class ClickRouter {
  private last: { id: string; at: number } | undefined;

  constructor(
    private readonly doubleClickMs: () => number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a click; returns true when it completes a double click (the pair is then consumed). */
  click(id: string): boolean {
    const at = this.now();
    const last = this.last;
    if (last?.id === id && at - last.at <= this.doubleClickMs()) {
      this.last = undefined;
      return true;
    }
    this.last = { id, at };
    return false;
  }
}

type Schedule = (fn: () => void, ms: number) => { cancel(): void };

const realSchedule: Schedule = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return {
    cancel: () => {
      clearTimeout(t);
    },
  };
};

/**
 * Click handling when the single-click action changes the tree (drill-in re-roots the Info Panel, so a
 * second click could never land on the same row): the single-click action waits out the double-click
 * window and is cancelled when a second click on the same id arrives in time.
 */
export class DeferredClicks {
  private pending: { id: string; timer: { cancel(): void } } | undefined;

  constructor(
    private readonly doubleClickMs: () => number,
    private readonly schedule: Schedule = realSchedule,
  ) {}

  click(id: string, onSingle: () => void, onDouble: () => void): void {
    const pending = this.pending;
    if (pending?.id === id) {
      pending.timer.cancel();
      this.pending = undefined;
      onDouble();
      return;
    }
    pending?.timer.cancel();
    const timer = this.schedule(() => {
      this.pending = undefined;
      onSingle();
    }, this.doubleClickMs());
    this.pending = { id, timer };
  }

  dispose(): void {
    this.pending?.timer.cancel();
    this.pending = undefined;
  }
}
