import type { SessionStore } from "../memory/session-store";

/**
 * A reset marker belongs to the whole foreground operation. A timed-out stream may
 * stop being awaited before its provider actually stops, so both sides must finish.
 */
export class ForegroundTurn {
  private sourceStarted = false;
  private sourceStopped = false;
  private operationFinished = false;
  private released = false;

  constructor(private readonly store: SessionStore, private readonly token: string) {}

  watch<T>(source: AsyncGenerator<T>): AsyncGenerator<T> {
    this.sourceStarted = true;
    const turn = this;
    return (async function* () {
      try {
        yield* source;
      } finally {
        turn.sourceStopped = true;
        turn.releaseIfFinished();
      }
    })();
  }

  finish(): void {
    this.operationFinished = true;
    this.releaseIfFinished();
  }

  private releaseIfFinished(): void {
    if (this.released || !this.operationFinished || (this.sourceStarted && !this.sourceStopped)) return;
    this.store.finishForegroundTurn(this.token);
    this.released = true;
  }
}
