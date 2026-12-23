import { replaceEqualDeep, useMatches, useRouter } from "@tanstack/react-router";
import { useCallback, useMemo, useSyncExternalStore } from "react";

import { searchDefaults } from "./defaults.js";
import { enqueue, findMatch, getQueue, isEmpty, unsent } from "./queue.js";
import type { SearchStateOptions } from "./queue.js";

export type { SearchStateOptions } from "./queue.js";

/**
 * nuqs-style URL state on top of TanStack Router: the route's `validateSearch` is the parser,
 * these hooks are `useQueryState`/`useQueryStates`.
 *
 * - Updates are optimistic: every hook reading a key sees the new value immediately.
 * - Updates in the same tick (or within a `debounce`/`throttle` window) are merged into one navigation.
 * - `null`, `undefined`, `""` and `[]` remove the key, so it reads as the schema default.
 * - Defaults are kept out of the URL by `searchParams()`' middleware.
 */

/** A file route (`Route`) whose `validateSearch` types the keys. */
export interface SearchRoute {
  id: string;
  options: { validateSearch?: unknown };
  types: { fullSearchSchema: object };
}
type SearchOf<R extends SearchRoute> = R["types"]["fullSearchSchema"];
type Patch<S, K extends keyof S> = { [P in K]?: S[P] | null };

/** Several search params as one state object; one navigation per update. */
export function useSearchStates<R extends SearchRoute, const K extends keyof SearchOf<R> & string>(
  route: R,
  keys: readonly K[],
  options: SearchStateOptions<keyof SearchOf<R> & string> = {},
) {
  type S = SearchOf<R>;
  const router = useRouter();
  const queue = getQueue(router);
  const { validateSearch } = route.options;
  const defaults = useMemo(() => searchDefaults(validateSearch), [validateSearch]);
  // Callers pass inline arrays; key the memos on the names, not the array identity.
  const keysKey = keys.join("\0");
  const stableKeys = useMemo(() => keysKey.split("\0") as K[], [keysKey]);

  // The value of every key: pending (empty reads as the default), else the URL as this route validated it.
  // Equal contents keep their identity, so a URL that lands what was pending renders nothing.
  const read = useMemo(() => {
    let last: Record<string, unknown> | undefined;
    return () => {
      const match = findMatch(router, route.id);
      const next: Record<string, unknown> = {};
      for (const key of stableKeys) {
        const source = unsent(queue, key, match);
        next[key] = !source ? match?.search[key] : isEmpty(source[key]) ? defaults[key] : source[key];
      }
      return (last = replaceEqualDeep(last, next));
    };
  }, [router, queue, route.id, stableKeys, defaults]);

  // Two triggers, one value: router changes (matches) and queue changes (pending).
  useMatches({ select: read } as never);
  const values = useSyncExternalStore(queue.subscribe, read, read) as Pick<S, K>;

  const { history, scroll, debounce, throttle } = options;
  const resetKey = options.reset?.join("\0");
  const set = useCallback(
    (
      update: Patch<S, K> | null | ((prev: Pick<S, K>) => Patch<S, K> | null),
      callOptions?: SearchStateOptions<keyof S & string>,
    ) => {
      // Functional updates chain on values queued earlier in the same tick.
      const patch = typeof update === "function" ? update(read() as Pick<S, K>) : update;
      const reset: readonly string[] = callOptions?.reset ?? (resetKey ? resetKey.split("\0") : []);
      const cleared = Object.fromEntries([...reset, ...(patch ? [] : stableKeys)].map((key) => [key, null]));
      return enqueue(
        router,
        route.id,
        { ...cleared, ...patch },
        { history, scroll, debounce, throttle, ...callOptions },
      );
    },
    [router, route.id, read, stableKeys, history, scroll, debounce, throttle, resetKey],
  );

  return [values, set] as const;
}

/** One search param as `[value, setValue]`, like `useState`. */
export function useSearchState<R extends SearchRoute, const K extends keyof SearchOf<R> & string>(
  route: R,
  key: K,
  options?: SearchStateOptions<keyof SearchOf<R> & string>,
) {
  type V = SearchOf<R>[K];
  const [values, setValues] = useSearchStates(route, [key], options);
  const set = useCallback(
    (update: V | null | ((prev: V) => V | null), callOptions?: SearchStateOptions<keyof SearchOf<R> & string>) =>
      setValues(
        (prev) =>
          ({
            [key]: typeof update === "function" ? (update as (prev: V) => V | null)(prev[key]) : update,
          }) as never,
        callOptions,
      ),
    [key, setValues],
  );
  return [values[key], set] as const;
}
