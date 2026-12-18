/** Executes one D1 request, optionally charging it to the current invocation. */
export type D1Call = <T>(execute: () => PromiseLike<T>) => Promise<T>;

/** Runs a D1 request outside the scheduled invocation's budget. */
export const runD1: D1Call = async (execute) => execute();

/** Signals that a scheduled phase reached its limit before issuing another D1 request. */
export class D1BudgetExceeded extends Error {}

/** Counts D1 requests for one invocation. A batch costs one request regardless of its SQL statement count. */
export class D1CallBudget {
  #remaining: number;

  /** Starts with an invocation-specific request allowance. */
  constructor(limit: number) {
    this.#remaining = limit;
  }

  /** Returns the number of requests that can still be issued. */
  get remaining() {
    return this.#remaining;
  }

  /** Charges each request before execution, keeping the requested capacity for later work. */
  track(reserve = 0): D1Call {
    return async (execute) => {
      if (this.#remaining <= reserve) {
        throw new D1BudgetExceeded("D1 call budget exhausted.");
      }
      this.#remaining--;
      return execute();
    };
  }
}
