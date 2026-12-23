import type { AnyRouter } from "@tanstack/react-router";

export interface SearchStateOptions {
  /** `push` adds a history entry; default `replace`. */
  history?: "push" | "replace";
  /** Scroll to top after the update; default `false`. */
  scroll?: boolean;
  /** Delay the URL write (ms) while still updating state immediately; restarts on each update. Wins over `throttle`. */
  debounce?: number;
  /** Write the URL at once, then at most once per this many ms with the latest values. */
  throttle?: number;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** The pending updates of one router: search params are global to the URL. */
export interface Queue {
  router: AnyRouter;
  /** Optimistic values not yet in the URL. */
  pending: Record<string, unknown>;
  /** The navigation the pending values will become; `null` when none is scheduled. */
  queued: { push: boolean; scroll: boolean; done: Deferred } | null;
  /** Pathname the pending values were written for; leaving it drops them. */
  pathname: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** When the timer fires (ms epoch); a fixed deadline is never postponed, only brought forward. */
  due: number;
  fixed: boolean;
  lastFlush: number;
  /** Navigations sent and not yet settled. */
  inflight: Set<Deferred>;
  listeners: Set<() => void>;
  subscribe: (listener: () => void) => () => void;
}

export const EMPTY: Record<string, unknown> = {};

const queues = new WeakMap<AnyRouter, Queue>();

/** Get-or-create; no side effects, so it is safe during render and SSR. */
export function getQueue(router: AnyRouter): Queue {
  let queue = queues.get(router);
  if (!queue) {
    const listeners = new Set<() => void>();
    queue = {
      router,
      pending: EMPTY,
      queued: null,
      pathname: undefined,
      timer: undefined,
      due: 0,
      fixed: false,
      lastFlush: 0,
      inflight: new Set(),
      listeners,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    queues.set(router, queue);
  }
  return queue;
}

export const isEmpty = (value: unknown) =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

const emit = (queue: Queue) => {
  for (const listener of queue.listeners) {
    listener();
  }
};

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The user went to another pathname: the updates were meant for the page they left. */
function drop(queue: Queue) {
  clearTimeout(queue.timer);
  queue.timer = undefined;
  queue.fixed = false;
  const waiting = [...queue.inflight, ...(queue.queued ? [queue.queued.done] : [])];
  queue.pending = EMPTY;
  queue.queued = null;
  queue.inflight.clear();
  emit(queue);
  for (const done of waiting) {
    done.resolve();
  }
}

// Runs from a timer, so it never throws: a failed navigation rejects the setters' promise instead.
async function flush(queue: Queue) {
  const { router } = queue;
  const sent = queue.pending;
  const job = queue.queued!;
  queue.timer = undefined;
  queue.fixed = false;
  queue.lastFlush = Date.now();
  queue.queued = null;
  queue.inflight.add(job.done);
  let failure: { error: unknown } | undefined;
  try {
    const patch = Object.fromEntries(
      Object.entries(sent).map(([key, value]) => [key, isEmpty(value) ? undefined : value]),
    );
    const location = {
      to: ".",
      hash: true,
      state: true,
      search: (prev: Record<string, unknown>) => ({ ...prev, ...patch }),
    };
    // Same URL: navigating would only re-run the loaders.
    const next = router.buildLocation({ ...location, _includeValidateSearch: true } as never);
    if (next.href !== router.latestLocation.href) {
      await router.navigate({
        ...location,
        replace: !job.push,
        resetScroll: job.scroll,
        hashScrollIntoView: false,
        // The page stays and already shows the value; a refused navigation would also never settle.
        ignoreBlocker: true,
      } as never);
    }
  } catch (error) {
    failure = { error };
  } finally {
    queue.inflight.delete(job.done);
    // The URL now owns what was sent (or kept its old values if navigating failed);
    // keep only values set again while navigating.
    const rest = Object.fromEntries(Object.entries(queue.pending).filter(([key, value]) => sent[key] !== value));
    queue.pending = Object.keys(rest).length > 0 ? rest : EMPTY;
    emit(queue);
    if (failure) {
      job.done.reject(failure.error);
    } else {
      job.done.resolve();
    }
  }
}

function schedule(queue: Queue, due: number, fixed: boolean) {
  clearTimeout(queue.timer);
  queue.due = due;
  queue.fixed = fixed;
  queue.timer = setTimeout(flush, Math.max(0, due - Date.now()), queue);
}

/** Merge a patch into the pending values and schedule one navigation; resolves when the URL holds it. */
export function enqueue(router: AnyRouter, patch: Record<string, unknown>, options: SearchStateOptions) {
  const queue = getQueue(router);
  const debounce = options.debounce ?? 0;
  const throttle = options.throttle ?? 0;
  const now = Date.now();

  if (queue.pathname === undefined && !router.isServer) {
    router.subscribe("onBeforeNavigate", ({ toLocation }) => {
      if (toLocation.pathname !== queue.pathname && (queue.pending !== EMPTY || queue.inflight.size > 0)) {
        drop(queue);
      }
    });
  }
  queue.pathname = router.latestLocation.pathname;

  queue.pending = { ...queue.pending, ...patch };
  queue.queued = {
    push: queue.queued?.push === true || options.history === "push",
    scroll: queue.queued?.scroll === true || options.scroll === true,
    done: queue.queued?.done ?? deferred(),
  };
  emit(queue);

  if (debounce > 0) {
    // A debounce restarts its own timer, but never postpones an immediate or throttled write.
    if (!queue.fixed) {
      schedule(queue, now + debounce, false);
    }
  } else {
    // An immediate update also writes any debounced one still waiting.
    const due = now + (throttle > 0 ? Math.max(0, queue.lastFlush + throttle - now) : 0);
    if (!queue.fixed || due < queue.due) {
      schedule(queue, due, true);
    }
  }
  return queue.queued.done.promise;
}
