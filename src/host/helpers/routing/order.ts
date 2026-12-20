import type { DeliverySettlement } from "@websocket/types";

/**
 * Merges notifications from several authoritative owners onto one public connection.
 *
 * Every owner allocates native sequence values from one namespace-wide
 * allocator, and each owner's own stream arrives in order. A sequenced item is
 * released only when every other source has confirmed that it already sent
 * everything it committed before that confirmation, and no other source holds
 * a lower value. A client therefore never observes a descending `serverSeq`,
 * and no notification is renumbered.
 */
export interface OrderGate {
  /** `seq` is undefined for notifications that only need to keep their place in their own source's stream. */
  push(source: string, seq: number | undefined, deliver: () => unknown, confirmations: readonly Promise<void>[],
    settled?: (outcome: DeliverySettlement) => void, bytes?: number): void;
  idle(): boolean;
  size(): number;
  bytes(): number;
  close(): void;
}

interface Item { readonly seq: number | undefined; readonly deliver: () => unknown; readonly bytes: number; readonly settled?: (outcome: DeliverySettlement) => void; ready: boolean; releasing?: boolean }
const settle = (callback: Item["settled"], outcome: DeliverySettlement): void => {
  try {
    callback?.(outcome);
  } catch { /* Settlement must not prevent other cleanup. */ }
};

export const createOrderGate = (options: { readonly timeoutMs: number; readonly maxHeld?: number; readonly maxHeldBytes?: number; onExceeded?(limitBytes: number, attemptedBytes: number): void; onStalled(): void }): OrderGate => {
  const queues = new Map<string, Item[]>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const clearTimers = (): void => {
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  };
  const maxHeld = options.maxHeld ?? 1_024;
  let held = 0;
  let heldBytes = 0;
  let closed = false;
  let flushing = false;
  const discard = (): void => {
    const items = [...queues.values()].flat();
    queues.clear();
    held = 0;
    heldBytes = 0;
    for (const item of items) settle(item.settled, "discarded");
  };
  const stall = (): void => {
    if (closed) return;
    closed = true;
    clearTimers();
    discard();
    options.onStalled();
  };
  const take = (source: string, queue: Item[]): void => {
    const item = queue.shift();
    if (queue.length === 0) queues.delete(source);
    if (item === undefined) return;
    held--;
    heldBytes -= item.bytes;
    try {
      const result = item.deliver();
      if (result instanceof Promise) {
        if (closed) {
          result.catch(() => undefined);
          settle(item.settled, "discarded");
          return;
        }
        item.releasing = true;
        const pendingQueue = queues.get(source) ?? queue;
        pendingQueue.unshift(item);
        queues.set(source, pendingQueue);
        held++;
        heldBytes += item.bytes;
        const timer = setTimeout(stall, options.timeoutMs);
        timers.add(timer);
        const finish = (outcome: DeliverySettlement): void => {
          clearTimeout(timer);
          timers.delete(timer);
          if (closed) return;
          pendingQueue.shift();
          if (pendingQueue.length === 0) queues.delete(source);
          held--;
          heldBytes -= item.bytes;
          settle(item.settled, outcome);
          flush();
        };
        result.then((delivered: unknown) => {
          finish(delivered === false ? "refused" : "delivered");
        }, () => {
          finish("refused");
        });
      } else settle(item.settled, result === false ? "refused" : "delivered");
    } catch { settle(item.settled, "refused"); }
  };
  const flush = (): void => {
    if (flushing) return;
    flushing = true;
    try {
      for (let progress = true; progress && !closed;) {
        progress = false;
        let lowest: { source: string; queue: Item[]; item: Item & { seq: number } } | undefined;
        for (const [source, queue] of [...queues]) {
          if (queues.get(source) !== queue) continue;
          const head = queue[0];
          if (head === undefined) continue;
          if (head.seq === undefined && !head.releasing) {
            take(source, queue);
            progress = true;
            continue;
          }
          // Behind an unsequenced head that is still being released, this source's next sequenced item
          // still bounds what other sources may send.
          const bound = head.seq === undefined ? queue.find((item) => item.seq !== undefined) : head;
          if (bound?.seq !== undefined && (lowest === undefined || bound.seq < lowest.item.seq)) {
            lowest = { source, queue, item: bound as Item & { seq: number } };
          }
        }
        if (!progress && lowest !== undefined && lowest.item === lowest.queue[0] && lowest.item.ready && !lowest.item.releasing) {
          take(lowest.source, lowest.queue);
          progress = true;
        }
      }
    } finally {
      flushing = false;
    }
  };
  return {
    push(source, seq, deliver, confirmations, settled, bytes = 0) {
      // A confirmation can fail after this gate stopped listening, for example when its link closes.
      for (const confirmation of confirmations) confirmation.catch(() => undefined);
      if (closed) {
        settle(settled, "discarded");
        return;
      }
      if (!Number.isSafeInteger(bytes) || bytes < 0 || held >= maxHeld || heldBytes + bytes > (options.maxHeldBytes ?? 2 * 1024 * 1024)) {
        if (heldBytes + bytes > (options.maxHeldBytes ?? 2 * 1024 * 1024)) options.onExceeded?.(options.maxHeldBytes ?? 2 * 1024 * 1024, heldBytes + bytes);
        stall();
        settle(settled, "discarded");
        return;
      }
      const item: Item = { seq, deliver, bytes, settled, ready: seq === undefined || confirmations.length === 0 };
      const queue = queues.get(source) ?? [];
      queues.set(source, queue);
      queue.push(item);
      held++;
      heldBytes += bytes;
      if (!item.ready) {
        const timer = setTimeout(stall, options.timeoutMs);
        timers.add(timer);
        Promise.all(confirmations).then(() => {
          clearTimeout(timer);
          timers.delete(timer);
          item.ready = true;
          flush();
        }, () => {
          clearTimeout(timer);
          timers.delete(timer);
          // An owner that cannot confirm may still hold an older value. The connection ends instead of guessing.
          stall();
        });
      }
      flush();
    },
    idle: () => held === 0,
    size: () => held,
    bytes: () => heldBytes,
    close() {
      closed = true;
      clearTimers();
      discard();
    },
  };
};
