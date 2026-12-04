/** Per-delivery cooldowns for starts the World refused before running a body. */
export class InlineStartBackoff {
  private readonly retryAt = new Map<string, number>();

  defer(stepId: string, seconds: number): void {
    this.retryAt.set(stepId, Date.now() + seconds * 1_000);
  }

  has(stepId: string): boolean {
    return this.retryAt.has(stepId);
  }

  /** Makes only the starts whose backoff elapsed eligible again. */
  releaseDue(): string[] {
    const now = Date.now();
    const due: string[] = [];
    for (const [id, at] of this.retryAt) {
      if (at > now) continue;
      this.retryAt.delete(id);
      due.push(id);
    }
    return due;
  }

  nextRetryAtMs(): number | undefined {
    let next: number | undefined;
    for (const at of this.retryAt.values()) {
      if (next === undefined || at < next) next = at;
    }
    return next;
  }

  /** A handoff covers every refused start, counting time already spent here. */
  remainingSeconds(): number | undefined {
    let latest: number | undefined;
    for (const at of this.retryAt.values()) {
      if (latest === undefined || at > latest) latest = at;
    }
    return latest === undefined
      ? undefined
      : Math.max(0, Math.ceil((latest - Date.now()) / 1_000));
  }
}
