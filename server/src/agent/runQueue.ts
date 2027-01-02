/** Each step down in priority counts as this much waiting, so low priority is slower but never starved. */
const STEP_MS = 5 * 60_000;

/** 0: a technician just decided it. 1: a person is waiting on the ticket. 2: alerts, schedules and tasks. */
export type Priority = 0 | 1 | 2;

interface Waiting {
  orgId: string;
  /** When it joined, moved back by its priority. Lowest goes first. */
  rank: number;
  start: (release: (() => void) | null) => void;
}

/** Hands out places for runs to work in: so many in all, and so many per client. */
export class RunQueue {
  private readonly working = new Map<string, number>();
  private total = 0;
  private waiting: Waiting[] = [];
  private closed = false;

  constructor(
    private readonly max: number,
    private readonly maxPerOrg: number,
  ) {}

  /** Resolves with the function that gives the place back, or null if the queue closed first. */
  take(orgId: string, priority: Priority, nowMs = Date.now()): Promise<(() => void) | null> {
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      this.waiting.push({ orgId, rank: nowMs + priority * STEP_MS, start: resolve });
      // Equal ranks keep the order they joined in.
      this.waiting.sort((a, b) => a.rank - b.rank);
      this.next();
    });
  }

  /** Nothing waiting starts after this. */
  close(): void {
    this.closed = true;
    const left = this.waiting;
    this.waiting = [];
    for (const w of left) w.start(null);
  }

  private next(): void {
    while (!this.closed && this.total < this.max) {
      // A client at its limit is passed over, so it doesn't hold up the others.
      const i = this.waiting.findIndex((w) => (this.working.get(w.orgId) ?? 0) < this.maxPerOrg);
      if (i < 0) return;
      const [{ orgId, start }] = this.waiting.splice(i, 1);
      this.total++;
      this.working.set(orgId, (this.working.get(orgId) ?? 0) + 1);
      let held = true;
      start(() => {
        if (!held) return;
        held = false;
        this.total--;
        const left = this.working.get(orgId)! - 1;
        if (left) this.working.set(orgId, left);
        else this.working.delete(orgId);
        this.next();
      });
    }
  }
}
