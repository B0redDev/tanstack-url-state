# tanstack-url-state

URL search params as React state for [TanStack Router](https://tanstack.com/router), in the style of [nuqs](https://nuqs.dev). The route's own `validateSearch` is the parser, so every key is typed once, links stay type-safe, and there is no second set of parsers to keep in sync.

```sh
bun add tanstack-url-state
```

Peer dependencies: `@tanstack/react-router` ^1.170, `react` ≥ 18, `zod` ^4.

## Declare the params on the route

```tsx
import { createFileRoute } from "@tanstack/react-router";
import { searchParams } from "tanstack-url-state";
import { z } from "zod";

export const Route = createFileRoute("/settings")({
  ...searchParams({
    section: z.enum(["models", "services"]).default("models").catch("models"),
    q: z.string().optional().catch(undefined),
  }),
  component: SettingsRoute,
});
```

`searchParams` returns `validateSearch` plus a middleware that keeps values equal to their default out of the URL (`/settings`, not `/settings?section=models`). Every key must be optional or have a `.default()`; `.catch()` turns a hand-edited bad value into the fallback instead of an error.

## Read and write

```tsx
import { useSearchState, useSearchStates } from "tanstack-url-state";

function SettingsRoute() {
  const [section, setSection] = useSearchState(Route, "section");
  const [filters, setFilters] = useSearchStates(Route, ["q", "section"]);

  setSection("services");
  setFilters({ q: "rome" }, { debounce: 300 });
  setFilters((prev) => ({ q: prev.q ? null : "rome" }));
  setFilters(null); // both keys back to their defaults
}
```

- **Optimistic:** every hook reading a key sees the new value at once, before the URL changes.
- **Batched:** updates in the same tick (or inside a `debounce` window) become one navigation.
- **Removal:** `null`, `undefined`, `""` and `[]` remove the key, which then reads as its default.
- **Few renders:** an update renders the components reading its keys once, setters keep their identity, and values keep theirs while their contents are equal. An update that leaves the URL as it is does not run the loaders again.
- **Bound to the page:** the `#hash` and history state are kept, and `useBlocker` is not asked, since the user stays on the page. When the user goes to another path, updates still waiting are dropped, so a debounced search never lands on the next page. Those made through the `Route` of a layout that stays go along: use the layout's own `Route` for its params.
- **Setters return a promise** that resolves once the URL holds the update (or the update was dropped), or rejects with the router's error if the navigation fails (the state then reads the URL again).

The hooks read the match of the route you pass, so a layout can read its child's params. When that route is not active they read the deepest active match.

Options, per hook or per call:

| Option | Default | Effect |
| --- | --- | --- |
| `history` | `"replace"` | `"push"` adds a history entry: use it for real navigation steps. |
| `scroll` | `false` | Scroll to the top after the update. |
| `debounce` | `0` | Milliseconds without updates to wait before writing the URL: for typing. |
| `throttle` | `0` | At most one URL write in this many milliseconds, the first at once: for sliders and dragging. |
| `reset` | none | Other keys of the route that every update puts back to their default, unless it sets them itself. |

The state updates immediately with both; if both are set, `debounce` wins. An update without either is written at once, together with any that are waiting: pass `{ debounce: 0 }` when the user presses Enter.

## Lists: pagination and sort

```tsx
import { pagination, searchParams, sortParam } from "tanstack-url-state";

export const Route = createFileRoute("/videos")({
  ...searchParams({
    ...pagination(), // page (default 1), perPage (default 20, at most 100)
    sort: sortParam(["title", "publishDate"], "-publishDate"), // "title" | "-title" | …
  }),
});
```

- `pagination({ perPage, maxPerPage })` gives `page` and `perPage` with defaults (kept out of the URL) and a fallback for junk such as `?page=abc`.
- A new filter should start from the first page: `useSearchState(Route, "q", { reset: ["page"] })` does so in the same navigation, and the component does not render when only `page` changes. Pass `{ reset: [] }` to one call to keep the page.
- `sortParam(sorts, fallback?)` accepts `field` and `-field` (descending) for every field in `sorts`, which may list bare or signed names; anything else reads as `fallback`, or as no sort.

`searchDefaults(schema)` returns what a search schema yields for an empty URL, if you need the defaults elsewhere.

## Other validators

`searchParams`, `pagination` and `sortParam` build zod schemas. The hooks work with any `validateSearch` the router accepts: Valibot, ArkType or another [Standard Schema](https://standardschema.dev), or a plain function. Add `stripSearchParams(searchDefaults(schema))` to the route's `search.middlewares` to keep defaults out of the URL.

## Bundle size

ESM only, one module per concern, `"sideEffects": false`: you ship what you import. `searchDefaults` needs nothing; `pagination` and `sortParam` need only `zod`; `searchParams` adds the router's `stripSearchParams`; the hooks need React and the router, and pull neither `zod` nor the route helpers. A test bundles each group to keep it that way.

## License

MIT
