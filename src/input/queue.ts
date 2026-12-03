// Keeps the input that reaches the engine in the order in which it happened (engine protocol §6.5, §14.5). Most input is sent at once, but
// a paste may have to read bytes first: a browser gives an image on the clipboard as a file, whose bytes arrive asynchronously, and keys
// typed meanwhile must not overtake the paste. The queue sends each message as soon as everything before it has been sent. A paste whose
// bytes cannot be read sends nothing and holds back nothing after it.

/** One message waiting to be sent: `send` runs once it is ready and everything before it has run; `dropped` if it never will. */
interface Entry {
  ready: boolean;
  send: () => void;
  dropped?: () => void;
}

export class InputQueue {
  readonly #entries: Entry[] = [];
  #draining = false;

  /** Sends now, or after the messages still waiting for their data; `dropped` runs instead if the queue is cleared first. */
  run(send: () => void, dropped?: () => void): void {
    this.#entries.push(dropped === undefined ? { ready: true, send } : { ready: true, send, dropped });
    this.#drain();
  }

  /** Sends with the value of `data` once it is ready, holding back everything that comes later until then. */
  after<T>(data: Promise<T>, send: (value: T) => void): void {
    const entry: Entry = { ready: false, send: () => undefined };
    this.#entries.push(entry);
    data.then(
      (value) => {
        entry.send = () => send(value);
        entry.ready = true;
        this.#drain();
      },
      () => {
        entry.ready = true;
        this.#drain();
      },
    );
  }

  /** Drops what waits, for a new session: messages for the old one must not reach the new one (spec §12.1, point 4). */
  clear(): void {
    for (const entry of this.#entries.splice(0)) entry.dropped?.();
  }

  #drain(): void {
    // A message sent from inside send() joins the end and is sent by this loop, so the order holds.
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#entries[0]?.ready === true) (this.#entries.shift() as Entry).send();
    } finally {
      this.#draining = false;
    }
  }
}
