/** Suppress at most one programmatic selection change, never a genuine mouse or keyboard gesture. */
export class Navigation {
  private sequence = 0;
  private token?: { id: number; uri: string; start: number; end: number; expires: number };

  arm(uri: string, start: number, end: number, now = Date.now()) {
    this.token = { id: ++this.sequence, uri, start, end, expires: now + 150 };
    return this.sequence;
  }
  cancel() {
    this.token = undefined;
  }
  consume(uri: string, start: number, end: number, user: boolean, now = Date.now()) {
    const token = this.token;
    this.cancel();
    return !user && !!token && token.id === this.sequence && now < token.expires &&
      uri === token.uri && start === token.start && end === token.end;
  }
}
