export class RunAbortedError extends Error {
  constructor(message = "Run aborted by user") {
    super(message);
    this.name = "RunAbortedError";
  }
}
