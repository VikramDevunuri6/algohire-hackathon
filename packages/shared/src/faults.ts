/**
 * Deterministic fault injection. Production code calls `faults.hit('name')` at points where a
 * crash would be interesting; tests arm a point so that the next hit throws (simulating the
 * process dying exactly there). Unarmed points are a no-op, so this costs nothing in production.
 */
export class InjectedFault extends Error {
  constructor(public readonly point: string) {
    super(`Injected fault at ${point}`);
  }
}

export class FaultInjector {
  private armed = new Map<string, number>();

  /** Arm `point` to throw the next `times` times it is hit. */
  arm(point: string, times = 1) {
    this.armed.set(point, times);
  }

  clear() {
    this.armed.clear();
  }

  async hit(point: string): Promise<void> {
    const remaining = this.armed.get(point);
    if (!remaining) return;
    if (remaining <= 1) this.armed.delete(point);
    else this.armed.set(point, remaining - 1);
    throw new InjectedFault(point);
  }
}

export const noFaults = new FaultInjector();
