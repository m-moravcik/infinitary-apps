/**
 * Which accounts are signed in on a host, so a saved pick or a clone can only
 * name one, and which account the owner rule picks for an address no project
 * holds yet. The home's sign-ins tell the registry through `setCheck` and `setAutomatic`.
 */
export class AccountCheck {
  private automatic:
    | ((host: string, owner: string, name: string) => Promise<string | undefined>)
    | undefined;
  private signedIn: ((host: string | null, id: string) => boolean) | undefined;

  setCheck(check: (host: string | null, id: string) => boolean): void {
    this.signedIn = check;
  }

  /** False only where a check is set and the host does not hold the account. */
  allows(host: string | null, id: string): boolean {
    return !this.signedIn || this.signedIn(host, id);
  }

  setAutomatic(
    choose: (host: string, owner: string, name: string) => Promise<string | undefined>,
  ): void {
    this.automatic = choose;
  }

  /** The account the owner rule gives an HTTPS address no project holds; none for SSH or where there is nothing to choose. */
  async forAddress(
    origin: string,
    host: string | null,
    owner: string,
    name: string,
  ): Promise<string | undefined> {
    if (host === null || !owner || !name || !/^https?:\/\//i.test(origin)) return undefined;
    return this.automatic?.(host, owner, name);
  }
}
