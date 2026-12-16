import { describe, expect, it } from "vitest";
import { runSerializedWrite, WriteRequestAbortedError, WriteRequestTracker } from "../src/write-lifecycle.js";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}

describe("WriteRequestTracker", () => {
  it("aborts and drains rollback-capable mutations after the ordinary request deadline", async () => {
    const tracker = new WriteRequestTracker();
    const sdk = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const operation = tracker
      .run(7, sdk.signal, "rollback", async (signal) => {
        observedSignal = signal;
        await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      })
      .then(
        () => undefined,
        (error: unknown) => error
      );

    await Promise.resolve();
    expect(tracker.activeCount).toBe(1);
    const result = await tracker.abortRollbackSafe("deadline");
    expect(result).toEqual({ aborted: 1, remaining: 0, finishOnly: 0 });
    expect(observedSignal?.aborted).toBe(true);
    expect(await operation).toBeInstanceOf(WriteRequestAbortedError);
    // The target settled with the only cancellation error the write tools
    // raise for a clean cancellation, so it counts as rolled back.
    expect(tracker.lastAbort).toEqual({ rolledBack: 1, completed: 0, rollbackFailed: 0 });

    // NEGATIVE control (L4-02): settling is not rolling back. A target whose
    // rollback failed rejects with a plain Error, and a target that returned
    // normally committed its effects. Before the fix the tracker resolved
    // every completion promise unconditionally, so both were indistinguishable
    // from a clean rollback and the HTTP layer could report "cancelled and
    // rolled back" for them.
    const mixed = new WriteRequestTracker();
    const failedRollback = mixed
      .run(12, new AbortController().signal, "rollback", async (signal) => {
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        throw new Error("rename_note: request cancelled, but rollback failed for 1 file(s): Dest.md");
      })
      .then(
        () => undefined,
        (error: unknown) => error
      );
    const completedAnyway = mixed.run(13, new AbortController().signal, "rollback", async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return "committed";
    });
    await Promise.resolve();
    const mixedResult = await mixed.abortRollbackSafe("deadline");
    expect(mixedResult).toEqual({ aborted: 2, remaining: 0, finishOnly: 0 });
    expect(await failedRollback).toBeInstanceOf(Error);
    expect(await completedAnyway).toBe("committed");
    expect(mixed.lastAbort).toEqual({ rolledBack: 0, completed: 1, rollbackFailed: 1 });

    // A rollback callback accepted by HTTP but dispatched only after the
    // deadline must be rejected before its first effect, not missed because it
    // was absent from the active set at abort time.
    let lateMutationRan = false;
    await expect(
      tracker.run(9, sdk.signal, "rollback", async () => {
        lateMutationRan = true;
      })
    ).rejects.toBeInstanceOf(WriteRequestAbortedError);
    expect(lateMutationRan).toBe(false);
    tracker.clearRollbackAbort();
    await tracker.run(10, new AbortController().signal, "rollback", async () => {
      lateMutationRan = true;
    });
    expect(lateMutationRan).toBe(true);
  });

  it("(negative-control) never aborts a finish-only atomic mutation", async () => {
    const tracker = new WriteRequestTracker();
    const gate = deferred();
    let observedSignal: AbortSignal | undefined;
    const operation = tracker.run(8, new AbortController().signal, "finish", async (signal) => {
      observedSignal = signal;
      await gate.promise;
      return "committed";
    });

    await Promise.resolve();
    const result = await tracker.abortRollbackSafe("deadline");
    expect(result).toEqual({ aborted: 0, remaining: 1, finishOnly: 1 });
    // No rollback target existed, so no outcome may be attributed to one.
    expect(tracker.lastAbort).toEqual({ rolledBack: 0, completed: 0, rollbackFailed: 0 });
    expect(observedSignal?.aborted).toBe(false);
    gate.resolve();
    expect(await operation).toBe("committed");
    expect(tracker.activeCount).toBe(0);

    tracker.closeAdmission("shutdown");
    let lateFinishRan = false;
    await expect(
      tracker.run(11, new AbortController().signal, "finish", async () => {
        lateFinishRan = true;
      })
    ).rejects.toBeInstanceOf(WriteRequestAbortedError);
    expect(lateFinishRan).toBe(false);
  });
});

describe("runSerializedWrite", () => {
  it("serializes two sessions sharing one persistence owner and rejects a cancelled waiter before mutation", async () => {
    const owner = {};
    const firstGate = deferred();
    const firstStarted = deferred();
    const order: string[] = [];
    const first = runSerializedWrite(owner, new AbortController().signal, async () => {
      order.push("first:start");
      firstStarted.resolve();
      await firstGate.promise;
      order.push("first:end");
    });
    await firstStarted.promise;

    const secondAbort = new AbortController();
    const second = runSerializedWrite(owner, secondAbort.signal, async () => {
      order.push("second:mutated");
    }).then(
      () => undefined,
      (error: unknown) => error
    );
    secondAbort.abort(new Error("cancel queued write"));
    firstGate.resolve();

    await first;
    expect(await second).toBeInstanceOf(WriteRequestAbortedError);
    expect(order).toEqual(["first:start", "first:end"]);
  });

  it("(negative-control) distinct persistence owners do not share a lane", async () => {
    const firstGate = deferred();
    const secondStarted = deferred();
    const first = runSerializedWrite({}, new AbortController().signal, async () => {
      await firstGate.promise;
    });
    const second = runSerializedWrite({}, new AbortController().signal, async () => {
      secondStarted.resolve();
    });

    await secondStarted.promise;
    firstGate.resolve();
    await Promise.all([first, second]);
  });
});
