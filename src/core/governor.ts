/** Per-tenant rate limit (token bucket) + monthly spend cap with reservations.
 *  Pure logic; the Worker keeps one instance per tenant inside a Durable Object
 *  so checks are serialized and survive restarts. */
export interface GovernorConfig { ratePerMin: number; burst: number; monthlyBudgetUsd: number }

export interface GovernorState {
  tokens: number; last: number;      // bucket
  month: string; spent: number;      // settled spend this month
  reserved: Record<string, number>;  // in-flight reservations (worst-case cost)
}

export type Decision =
  | { ok: true; reservation: string }
  | { ok: false; status: 429 | 402; reason: string; retryAfter?: number };

export class Governor {
  s: GovernorState;
  constructor(public cfg: GovernorConfig, s?: GovernorState) {
    this.s = s ?? { tokens: cfg.burst, last: 0, month: "", spent: 0, reserved: {} };
  }

  private roll(now: number) {
    const m = new Date(now).toISOString().slice(0, 7);
    if (m !== this.s.month) { this.s.month = m; this.s.spent = 0; }
    if (this.s.last) {
      const refill = ((now - this.s.last) / 60000) * this.cfg.ratePerMin;
      this.s.tokens = Math.min(this.cfg.burst, this.s.tokens + refill);
    }
    this.s.last = now;
  }

  committed(): number {
    return this.s.spent + Object.values(this.s.reserved).reduce((a, b) => a + b, 0);
  }

  admit(estimateUsd: number, now = Date.now(), id: string = crypto.randomUUID()): Decision {
    this.roll(now);
    if (this.s.tokens < 1) {
      const retryAfter = Math.ceil(((1 - this.s.tokens) / this.cfg.ratePerMin) * 60);
      return { ok: false, status: 429, reason: "rate limit", retryAfter };
    }
    if (this.committed() + estimateUsd > this.cfg.monthlyBudgetUsd) {
      return { ok: false, status: 402, reason: `monthly budget $${this.cfg.monthlyBudgetUsd} reached` };
    }
    this.s.tokens -= 1;
    this.s.reserved[id] = estimateUsd;
    return { ok: true, reservation: id };
  }

  /** Replace the worst-case reservation with the real cost from provider usage. */
  settle(id: string, actualUsd: number) {
    const { [id]: _drop, ...rest } = this.s.reserved;
    this.s.reserved = rest;
    this.s.spent += actualUsd;
  }
}
