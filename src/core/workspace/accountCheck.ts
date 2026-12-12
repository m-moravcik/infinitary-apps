/**
 * Which accounts are signed in on a host, so a saved pick or a clone can only
 * name one. The home's sign-ins tell the registry through `setCheck`.
 */
export class AccountCheck {
  private signedIn: ((host: string | null, id: string) => boolean) | undefined;

  setCheck(check: (host: string | null, id: string) => boolean): void {
    this.signedIn = check;
  }

  /** False only where a check is set and the host does not hold the account. */
  allows(host: string | null, id: string): boolean {
    return !this.signedIn || this.signedIn(host, id);
  }
}
