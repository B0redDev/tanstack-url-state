import type { AnyRouter, ParsedLocation } from "@tanstack/react-router";

/** `K`: the keys `reset` may name; the hooks accept those of their route. */
export interface SearchStateOptions<K extends string = never> {
  /** `push` adds a history entry; default `replace`. */
  history?: "push" | "replace";
  /** Scroll to top after the update; default `false`. */
  scroll?: boolean;
  /** Delay the URL write (ms) while still updating state immediately; restarts on each update. Wins over `throttle`. */
  debounce?: number;
  /** Write the URL at once, then at most once per this many ms with the latest values. */
  throttle?: number;
  /** Other keys every update puts back to their default, unless it sets them: `["page"]` for a filter. */
  reset?: readonly K[];
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface Match {
  routeId: string;
  pathname: string;
}

/** One update and the match it was made for: the same route with other path params is another page. */
interface Update extends Partial<Match> {
  /** A navigation has written it; it stays pending until that navigation settles. */
  sent: boolean;
}

/** The pending updates of one router: search params are global to the URL. */
export interface Queue {
  router: AnyRouter;
  /** Optimistic values not yet in the URL. */
  pending: Record<string, unknown>;
  /** Dropped values, which the page being left shows until the next one replaces it. */
  leaving: Record<string, unknown>;
  /** The last update of each pending or leaving key: two updates may set the same value. */
  updates: Map<string, Update>;
  /** The navigation the pending values will become; `null` when none is scheduled. */
  queued: { push: boolean; scroll: boolean; done: Deferred } | null;
  /** Subscribed to the router's navigations. */
  watching: boolean;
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
      leaving: EMPTY,
      updates: new Map(),
      queued: null,
      watching: false,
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

/** The match a hook reads: its route's, or the deepest one when that route is not active. */
export function findMatch(router: AnyRouter, routeId: string) {
  const { matches } = router.state;
  return matches.find((match) => match.routeId === routeId) ?? matches[matches.length - 1];
}

const isFor = (update: Update | undefined, match: Match | undefined) =>
  update?.routeId === match?.routeId && update?.pathname === match?.pathname;

/** The values holding an update of `key` that the reader of `match` sees before the URL does. */
export function unsent(queue: Queue, key: string, match: Match | undefined) {
  if (key in queue.pending) {
    return queue.pending;
  }
  return key in queue.leaving && isFor(queue.updates.get(key), match) ? queue.leaving : undefined;
}

/**
 * Drops the updates made for matches that `location` leaves. Those of a shared layout go along, unless
 * already written: then the location the user goes to has the last word.
 */
function leave(queue: Queue, location: ParsedLocation) {
  const { router, pending } = queue;
  // Compared with the page on screen: `resolvedLocation` changes only after the page has rendered.
  if (pending === EMPTY || location.pathname === router.state.matches.at(-1)?.pathname) {
    return;
  }
  const matches = router.matchRoutes(location);
  const kept: Record<string, unknown> = {};
  const left: Record<string, unknown> = {};
  for (const key of Object.keys(pending)) {
    const update = queue.updates.get(key);
    const stays = !update?.sent && matches.some((match) => isFor(update, match));
    (stays ? kept : left)[key] = pending[key];
  }
  queue.leaving = { ...queue.leaving, ...left };
  if (Object.keys(kept).length > 0) {
    queue.pending = kept;
    return;
  }
  clearTimeout(queue.timer);
  queue.timer = undefined;
  queue.fixed = false;
  const waiting = [...queue.inflight, ...(queue.queued ? [queue.queued.done] : [])];
  queue.pending = EMPTY;
  queue.queued = null;
  queue.inflight.clear();
  for (const done of waiting) {
    done.resolve();
  }
}

function watch(queue: Queue) {
  queue.watching = true;
  queue.router.subscribe("onBeforeNavigate", ({ toLocation }) => leave(queue, toLocation));
  // The next page is on screen, or the user came back to this one: the URL is right again.
  queue.router.subscribe("onResolved", () => {
    if (queue.leaving !== EMPTY) {
      queue.leaving = EMPTY;
      emit(queue);
    }
  });
}

// Runs from a timer, so it never throws: a failed navigation rejects the setters' promise instead.
async function flush(queue: Queue) {
  const { router } = queue;
  const sent = queue.pending;
  const job = queue.queued!;
  const updates = new Map(queue.updates);
  for (const key of Object.keys(sent)) {
    updates.get(key)!.sent = true;
  }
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
    // Same URL and already on screen: navigating would only re-run the loaders.
    const next = router.buildLocation({ ...location, _includeValidateSearch: true } as never);
    if (next.href !== router.latestLocation.href || router.state.isLoading) {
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
    const rest = Object.fromEntries(Object.entries(queue.pending).filter(([key]) => queue.updates.get(key) !== updates.get(key)));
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
export function enqueue(
  router: AnyRouter,
  routeId: string,
  patch: Record<string, unknown>,
  options: SearchStateOptions<string>,
) {
  const queue = getQueue(router);
  const debounce = options.debounce ?? 0;
  const throttle = options.throttle ?? 0;
  const now = Date.now();

  if (!queue.watching && !router.isServer) {
    watch(queue);
  }
  const match = findMatch(router, routeId);
  const update = { routeId: match?.routeId, pathname: match?.pathname, sent: false };
  for (const key of Object.keys(patch)) {
    queue.updates.set(key, update);
  }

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
  const { promise } = queue.queued.done;
  // The old page updates while the next one is already loading.
  leave(queue, router.latestLocation);
  return promise;
}
