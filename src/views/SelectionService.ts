import { Emitter } from '../util/emitter';

/**
 * The "current session" selected in the Sessions Panel. The Session Info Panel (phase 4) follows it; the
 * selection never opens a chat tab by itself.
 */
export class SelectionService {
  private current: string | undefined;
  private readonly emitter = new Emitter<string | undefined>();
  readonly onDidChange = this.emitter.event;

  get sessionId(): string | undefined {
    return this.current;
  }

  set(sessionId: string | undefined): void {
    if (sessionId === this.current) return;
    this.current = sessionId;
    this.emitter.fire(sessionId);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
