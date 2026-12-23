import { afterEach, describe, expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useBlocker,
  useRouter,
} from "@tanstack/react-router";
import { act, memo } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { z } from "zod";

import { searchDefaults, searchParams, useSearchState, useSearchStates } from "../src/index.js";
import type { SearchRoute } from "../src/index.js";

const shape = {
  tab: z.enum(["models", "services"]).default("models").catch("models"),
  q: z.string().optional().catch(undefined),
  tags: z.array(z.string()).optional().catch(undefined),
  other: z.string().optional().catch(undefined),
};

describe("searchDefaults", () => {
  test("returns only the defaulted keys, which the strip middleware drops from the URL", () => {
    expect(searchDefaults(z.object({ ...shape, page: z.number().default(1) }))).toEqual({ tab: "models", page: 1 });
    expect(searchDefaults(undefined)).toEqual({});
  });
});

type TestRoute = SearchRoute & { types: { fullSearchSchema: z.output<z.ZodObject<typeof shape>> } };
type Values = { tab: "models" | "services"; q?: string };

interface SetupOptions {
  /** Renders a hook of the child route's state in the root route's component. */
  layout?: boolean;
  /** Adds a loader to both routes that re-runs whenever their search changes. */
  loader?: () => unknown;
  /** Mounts a `useBlocker` that blocks every navigation. */
  blocker?: boolean;
  isServer?: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function setup(initialUrl = "/", options: SetupOptions = {}) {
  const seen: {
    values?: Values;
    tab?: string;
    tags?: string[];
    layout?: Values;
    tabOnly?: string;
    renders: number;
    tabOnlyRenders: number;
  } = { renders: 0, tabOnlyRenders: 0 };
  const actions: {
    set?: ReturnType<typeof useSearchStates<TestRoute, "tab" | "q">>[1];
    setTab?: ReturnType<typeof useSearchState<TestRoute, "tab">>[1];
    setTags?: ReturnType<typeof useSearchState<TestRoute, "tags">>[1];
  } = {};

  // Routes are looked up by id so components need no reference to the routes they belong to.
  const useRoute = (id: "/" | "/b") => (useRouter().routesById as Record<string, unknown>)[id] as TestRoute;

  function Layout(): null {
    seen.layout = useSearchStates(useRoute("/"), ["tab", "q"])[0];
    return null;
  }
  function Blocker(): null {
    useBlocker({ shouldBlockFn: () => true, enableBeforeUnload: false });
    return null;
  }
  // memo: only its own subscriptions may re-render it, not its parent.
  const TabOnly = memo(function TabOnly({ id }: { id: "/" | "/b" }): null {
    seen.tabOnly = useSearchState(useRoute(id), "tab")[0];
    seen.tabOnlyRenders++;
    return null;
  });
  function View({ id }: { id: "/" | "/b" }): ReactNode {
    const route = useRoute(id);
    const [values, set] = useSearchStates(route, ["tab", "q"]);
    const [tab, setTab] = useSearchState(route, "tab");
    const [tags, setTags] = useSearchState(route, "tags");
    seen.renders++;
    seen.values = values;
    seen.tab = tab;
    seen.tags = tags;
    actions.set = set;
    actions.setTab = setTab;
    actions.setTags = setTags;
    return (
      <>
        <p>{values.q}</p>
        <i>{values.tab}</i>
        <TabOnly id={id} />
        {options.blocker ? <Blocker /> : null}
      </>
    );
  }

  const rootRoute = createRootRoute({
    component: function Root(): ReactNode {
      return (
        <>
          {options.layout ? <Layout /> : null}
          <Outlet />
        </>
      );
    },
  });
  const makeRoute = (path: "/" | "/b") =>
    createRoute({
      getParentRoute: () => rootRoute,
      path,
      ...searchParams(shape),
      loaderDeps: options.loader
        ? ({ search }) => ({ tab: search.tab, q: search.q, tags: search.tags })
        : undefined,
      loader: options.loader,
      component: function Page(): ReactNode {
        return <View id={path} />;
      },
    });
  const history = createMemoryHistory({ initialEntries: [initialUrl] });
  const router = createRouter({
    routeTree: rootRoute.addChildren([makeRoute("/"), makeRoute("/b")]),
    history,
    isServer: options.isServer,
  });
  return { router, history, seen, actions };
}

const roots: Root[] = [];
function unmountAll() {
  act(() => {
    for (const root of roots.splice(0)) {
      root.unmount();
    }
  });
}
afterEach(unmountAll);

async function mount(context: ReturnType<typeof setup>) {
  const root = createRoot(document.createElement("div"));
  roots.push(root);
  await act(async () => {
    await context.router.load();
    root.render(<RouterProvider router={context.router} />);
  });
}

describe("useSearchStates", () => {
  test("reads defaults and URL values through the route schema, falling back on bad input", async () => {
    const context = setup("/?tab=nope&q=hello");
    await mount(context);
    expect(context.seen.values).toEqual({ tab: "models", q: "hello" });
  });

  test("merges updates made in the same tick into one navigation and shows them before it lands", async () => {
    const context = setup();
    await mount(context);
    const before = context.history.length;
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ tab: "services" }, { history: "push" });
      context.actions.set?.({ q: "rome" }, { history: "push" });
    });
    expect(context.seen.values).toEqual({ tab: "services", q: "rome" });
    expect(context.router.state.location.search).toEqual({});
    await act(async () => {
      await flushed;
    });
    expect(context.history.length).toBe(before + 1);
    expect(context.router.state.location.search).toEqual({ tab: "services", q: "rome" });
  });

  test("keeps defaults out of the URL and removes keys set to null or an empty string", async () => {
    const context = setup("/?tab=services&q=rome");
    await mount(context);
    await act(async () => {
      await context.actions.set?.({ tab: "models", q: "" });
    });
    expect(context.router.state.location.href).toBe("/");
    expect(context.seen.values).toEqual({ tab: "models" });
    await act(async () => {
      await context.actions.setTab?.("services");
    });
    await act(async () => {
      await context.actions.setTab?.(null);
    });
    expect(context.router.state.location.href).toBe("/");
    expect(context.seen.tab).toBe("models");
  });

  test("debounced updates change the state at once and the URL only when the window ends", async () => {
    const context = setup();
    await mount(context);
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ q: "r" }, { debounce: 30 });
    });
    act(() => {
      context.actions.set?.({ q: "ro" }, { debounce: 30 });
    });
    expect(context.seen.values?.q).toBe("ro");
    expect(context.router.state.location.search).toEqual({});
    await act(async () => {
      await flushed;
    });
    expect(context.router.state.location.search).toEqual({ q: "ro" });
  });

  test("a failed navigation rejects the setter's promise and the state falls back to the URL", async () => {
    const context = setup("/?q=rome");
    await mount(context);
    context.router.navigate = () => Promise.reject(new Error("navigation failed"));
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ q: "milan" });
    });
    expect(context.seen.values?.q).toBe("milan");
    await act(async () => {
      await expect(flushed).rejects.toThrow("navigation failed");
    });
    expect(context.seen.values?.q).toBe("rome");
  });
});

describe("regressions", () => {
  test("a debounced update is dropped when the user navigates to another path", async () => {
    const context = setup();
    await mount(context);
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ q: "x" }, { debounce: 60 });
    });
    expect(context.seen.values?.q).toBe("x");
    await act(async () => {
      await context.router.navigate({ to: "/b" });
    });
    expect(context.router.state.location.pathname).toBe("/b");
    expect(context.seen.values?.q).toBeUndefined();
    await act(async () => {
      await flushed;
    });
    // Past the debounce window: nothing was written to the new page.
    await act(async () => {
      await sleep(100);
    });
    expect(context.router.state.location.href).toBe("/b");
    expect(context.seen.values?.q).toBeUndefined();
  });

  test("an update keeps the hash and the history state", async () => {
    const context = setup();
    await mount(context);
    await act(async () => {
      await context.router.navigate({ to: "/", hash: "frag", state: { foo: 1 } as never });
    });
    await act(async () => {
      await context.actions.set?.({ q: "x" });
    });
    expect(context.router.state.location.href).toBe("/?q=x#frag");
    expect(context.router.state.location.state).toMatchObject({ foo: 1 });
  });

  test("an immediate update is written at once even when a debounced one follows in the same tick", async () => {
    const context = setup();
    await mount(context);
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.setTab?.("services");
      context.actions.set?.({ q: "y" }, { debounce: 400 });
    });
    const start = performance.now();
    await act(async () => {
      await flushed;
    });
    expect(performance.now() - start).toBeLessThan(200);
    expect(context.router.state.location.search.tab).toBe("services");
  });

  test("throttle writes the first update at once, then the latest value once per window", async () => {
    const context = setup();
    await mount(context);
    let writes = 0;
    context.history.subscribe(() => {
      writes++;
    });
    const throttle = { throttle: 250 };
    let first: Promise<void> | undefined;
    let last: Promise<void> | undefined;
    act(() => {
      first = context.actions.set?.({ q: "a" }, throttle);
    });
    await act(async () => {
      await first;
    });
    expect(writes).toBe(1);
    expect(context.router.state.location.search).toEqual({ q: "a" });

    act(() => {
      context.actions.set?.({ q: "b" }, throttle);
    });
    expect(context.seen.values?.q).toBe("b");
    act(() => {
      last = context.actions.set?.({ q: "c" }, throttle);
    });
    expect(context.seen.values?.q).toBe("c");
    expect(writes).toBe(1);
    expect(context.router.state.location.search).toEqual({ q: "a" });

    await act(async () => {
      await last;
    });
    expect(writes).toBe(2);
    expect(context.router.state.location.search).toEqual({ q: "c" });
  });

  for (const withLoader of [false, true]) {
    test(`one update renders the reading component once and keeps the setter identity (${withLoader ? "with" : "without"} a loader)`, async () => {
      const context = setup("/", withLoader ? { loader: () => sleep(20) } : {});
      await mount(context);
      const { set, setTab } = context.actions;
      context.seen.renders = 0;
      let flushed: Promise<void> | undefined;
      act(() => {
        flushed = set?.({ q: "x" });
      });
      await act(async () => {
        await flushed;
      });
      expect(context.router.state.location.search).toEqual({ q: "x" });
      expect(context.seen.renders).toBe(1);
      expect(context.actions.set).toBe(set);
      expect(context.actions.setTab).toBe(setTab);
    });
  }

  test("a component reading only tab does not render when q changes", async () => {
    const context = setup();
    await mount(context);
    context.seen.tabOnlyRenders = 0;
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ q: "x" });
    });
    await act(async () => {
      await flushed;
    });
    expect(context.seen.values?.q).toBe("x");
    expect(context.seen.tabOnlyRenders).toBe(0);

    // The component does render when its own key changes.
    await act(async () => {
      await context.actions.setTab?.("services");
    });
    expect(context.seen.tabOnly).toBe("services");
    expect(context.seen.tabOnlyRenders).toBeGreaterThan(0);
  });

  test("set(null) resets every key of the hook and leaves other keys in the URL", async () => {
    const context = setup("/?tab=services&q=rome&other=keep");
    await mount(context);
    await act(async () => {
      await context.actions.set?.(null);
    });
    expect(context.router.state.location.search).toEqual({ other: "keep" });
    expect(context.seen.values).toEqual({ tab: "models", q: undefined });
  });

  test("a hook in the root layout reads the child route's validated value and default", async () => {
    for (const [url, expected] of [
      ["/?tab=nope&q=hi", { tab: "models", q: "hi" }],
      ["/", { tab: "models", q: undefined }],
    ] as const) {
      const context = setup(url, { layout: true });
      await mount(context);
      expect(context.seen.layout).toEqual(expected);
      expect(context.seen.layout?.tab).toBe("models");
      unmountAll();
    }
  });

  test("setting a value the URL already has does not run the loader again", async () => {
    let loads = 0;
    const context = setup("/?q=rome", {
      loader: () => {
        loads++;
      },
    });
    await mount(context);
    expect(loads).toBe(1);
    await act(async () => {
      await context.actions.set?.({ q: "rome" });
    });
    await act(async () => {
      await context.actions.set?.({ tab: "models" });
    });
    expect(loads).toBe(1);

    // The loader does react to a real change, so the checks above are not vacuous.
    await act(async () => {
      await context.actions.set?.({ q: "milan" });
    });
    expect(loads).toBe(2);
  });

  test("an array keeps its identity once the URL holds it", async () => {
    const context = setup();
    await mount(context);
    context.seen.renders = 0;
    const tags = ["a", "b"];
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.setTags?.(tags);
    });
    expect(context.seen.tags).toBe(tags);
    await act(async () => {
      await flushed;
    });
    expect(context.router.state.location.search).toEqual({ tags });
    expect(context.seen.tags).toBe(tags);
    expect(context.seen.renders).toBe(1);
  });

  test("two routers mounted at the same time do not share pending values", async () => {
    const first = setup();
    const second = setup();
    await mount(first);
    await mount(second);
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = first.actions.set?.({ q: "a" }, { debounce: 60 });
    });
    expect(first.seen.values?.q).toBe("a");
    expect(second.seen.values?.q).toBeUndefined();
    await act(async () => {
      await flushed;
    });
    expect(first.router.state.location.search).toEqual({ q: "a" });
    expect(second.router.state.location.search).toEqual({});
    expect(second.seen.values?.q).toBeUndefined();
  });

  test("a server render outputs the URL's value", async () => {
    const context = setup("/?tab=services&q=hello", { isServer: true });
    await context.router.load();
    const html = renderToString(<RouterProvider router={context.router} />);
    expect(html).toContain("<p>hello</p>");
    expect(html).toContain("<i>services</i>");
  });

  test("a blocker does not stop a setter from writing the URL, and its promise settles", async () => {
    const context = setup("/", { blocker: true });
    await mount(context);
    let flushed: Promise<void> | undefined;
    act(() => {
      flushed = context.actions.set?.({ q: "x" });
    });
    await act(async () => {
      await flushed;
    });
    expect(context.router.state.location.search).toEqual({ q: "x" });

    // The blocker is active: a regular navigation does not get through.
    await act(async () => {
      void context.router.navigate({ to: "/b" });
      await sleep(50);
    });
    expect(context.router.state.location.pathname).toBe("/");
  });
});
