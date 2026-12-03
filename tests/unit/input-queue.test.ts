import { describe, expect, it } from "vitest";
import { InputQueue } from "../../src/input/queue.ts";

// The order of the input that reaches the engine (src/input/queue.ts): a paste whose bytes are still being read holds back what comes
// after it, and nothing else waits.

/** A promise with its settling functions. */
function deferred<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Lets settled promises run their callbacks. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the input queue", () => {
  it("sends at once while nothing waits", () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    queue.run(() => sent.push("a"));
    queue.run(() => sent.push("b"));
    expect(sent).toEqual(["a", "b"]);
  });

  it("holds back what comes after a paste until its bytes are read, and then sends in order", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const bytes = deferred<string>();
    queue.run(() => sent.push("before"));
    queue.after(bytes.promise, (value) => sent.push(`paste ${value}`));
    queue.run(() => sent.push("key"));
    expect(sent).toEqual(["before"]);
    bytes.resolve("png");
    await settle();
    expect(sent).toEqual(["before", "paste png", "key"]);
  });

  it("keeps the order of two pastes whose bytes arrive in the other order", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const first = deferred<string>();
    const second = deferred<string>();
    queue.after(first.promise, (value) => sent.push(value));
    queue.after(second.promise, (value) => sent.push(value));
    second.resolve("second");
    await settle();
    expect(sent).toEqual([]);
    first.resolve("first");
    await settle();
    expect(sent).toEqual(["first", "second"]);
  });

  it("sends nothing for a paste whose bytes could not be read, and holds back nothing after it", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const bytes = deferred<string>();
    queue.after(bytes.promise, (value) => sent.push(value));
    queue.run(() => sent.push("key"));
    bytes.reject(new Error("unreadable"));
    await settle();
    expect(sent).toEqual(["key"]);
  });

  it("sends a message that a send makes after everything already waiting", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const bytes = deferred<string>();
    queue.after(bytes.promise, () => {
      sent.push("paste");
      queue.run(() => sent.push("from inside"));
    });
    queue.run(() => sent.push("key"));
    bytes.resolve("");
    await settle();
    expect(sent).toEqual(["paste", "key", "from inside"]);
  });

  it("tells a waiting message that it was dropped, so that a copy can give up, and never sends it", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const dropped: string[] = [];
    const bytes = deferred<string>();
    queue.after(bytes.promise, () => sent.push("paste"));
    queue.run(
      () => sent.push("copy"),
      () => dropped.push("copy"),
    );
    queue.clear();
    bytes.resolve("");
    await settle();
    expect(sent).toEqual([]);
    expect(dropped).toEqual(["copy"]);
    // A message that was sent is not dropped later.
    queue.run(
      () => sent.push("sent"),
      () => dropped.push("sent"),
    );
    queue.clear();
    expect(dropped).toEqual(["copy"]);
  });

  it("drops what waits when it is cleared, for a new session", async () => {
    const queue = new InputQueue();
    const sent: string[] = [];
    const bytes = deferred<string>();
    queue.after(bytes.promise, () => sent.push("old paste"));
    queue.run(() => sent.push("old key"));
    queue.clear();
    bytes.resolve("");
    await settle();
    queue.run(() => sent.push("new key"));
    expect(sent).toEqual(["new key"]);
  });
});
