/**
 * The accounts a repository registry knows of: which ids are signed in on a
 * host, so a saved pick or a clone can only name one, and the account each
 * clone in flight is made as, which the git helper's routes read so a
 * repository no registered address names yet is still fetched as the account
 * that found it.
 */
export class AccountClones {
  private signedIn: ((host: string | null, id: string) => boolean) | undefined;
  private readonly inFlight = new Map<string, string>();

  setCheck(check: (host: string | null, id: string) => boolean): void {
    this.signedIn = check;
  }

  /** False only where a check is set and the host does not hold the account. */
  allows(host: string | null, id: string): boolean {
    return !this.signedIn || this.signedIn(host, id);
  }

  pending(): { origin: string; account: string }[] {
    return [...this.inFlight].map(([origin, account]) => ({ origin, account }));
  }

  /** Runs a clone with its route published, and takes the route away however it ends. */
  async during<T>(
    origin: string,
    account: string,
    changed: () => void,
    run: () => Promise<T>,
  ): Promise<T> {
    this.inFlight.set(origin, account);
    changed();
    try {
      return await run();
    } finally {
      this.inFlight.delete(origin);
      changed();
    }
  }
}
