import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { pagination, searchDefaults, sortParam } from "../src/index.js";

describe("sortParam", () => {
  test("accepts each field ascending and descending, whatever form the list uses", () => {
    const bare = sortParam(["name", "createdAt"]);
    const signed = sortParam(["title", "-title"]);
    expect(bare.parse("name")).toBe("name");
    expect(bare.parse("-createdAt")).toBe("-createdAt");
    expect(signed.parse("-title")).toBe("-title");
    expect(signed.parse("title")).toBe("title");
  });

  test("unknown or malformed values fall back instead of failing the route", () => {
    expect(sortParam(["name"]).parse("password")).toBeUndefined();
    expect(sortParam(["name"]).parse(["name"])).toBeUndefined();
    expect(sortParam(["publishDate"], "-publishDate").parse("--x")).toBe("-publishDate");
    expect(sortParam(["publishDate"], "-publishDate").parse(undefined)).toBe("-publishDate");
  });
});

describe("searchDefaults", () => {
  test("a required key next to a defaulted one reports only the default", () => {
    const schema = z.object({ id: z.string(), tab: z.string().default("a"), q: z.string().optional() });
    expect(searchDefaults(schema)).toEqual({ tab: "a" });
  });

  test("a key with only a catch reports its fallback", () => {
    expect(searchDefaults(z.object({ n: z.number().catch(3) }))).toEqual({ n: 3 });
  });

  test("a refined object that needs a key still yields nothing instead of throwing", () => {
    const schema = z
      .object({ id: z.string(), tab: z.string().default("a") })
      .refine((value) => value.id !== "x");
    expect(searchDefaults(schema)).toEqual({});
  });

  test("a refined object that accepts {} reports its defaults", () => {
    const schema = z.object({ tab: z.string().default("a") }).refine(() => true);
    expect(searchDefaults(schema)).toEqual({ tab: "a" });
  });

  test("a hand-written Standard Schema object", () => {
    const schema = {
      "~standard": { version: 1, vendor: "test", validate: () => ({ value: { tab: "a", q: undefined } }) },
    };
    expect(searchDefaults(schema)).toEqual({ tab: "a" });
  });

  test("a plain function", () => {
    expect(searchDefaults((input: Record<string, unknown>) => ({ page: 1, ...input }))).toEqual({ page: 1 });
  });

  test("a function that throws yields nothing", () => {
    expect(
      searchDefaults(() => {
        throw new Error("nope");
      }),
    ).toEqual({});
  });

  test("an async validator yields nothing and leaves no unhandled rejection", async () => {
    const rejected: unknown[] = [];
    const onRejection = (reason: unknown) => rejected.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      expect(searchDefaults(async () => ({ page: 1 }))).toEqual({});
      expect(searchDefaults(async () => Promise.reject(new Error("late")))).toEqual({});
      const turn = Promise.withResolvers<void>();
      setImmediate(turn.resolve); // unhandled rejections surface on the next event-loop turn
      await turn.promise;
      expect(rejected).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("anything else, and the same schema twice", () => {
    expect(searchDefaults(undefined)).toEqual({});
    expect(searchDefaults(null)).toEqual({});
    expect(searchDefaults("x")).toEqual({});
    expect(searchDefaults({})).toEqual({});
    const schema = z.object({ tab: z.string().default("a") });
    expect(searchDefaults(schema)).toBe(searchDefaults(schema));
  });
});

describe("pagination", () => {
  test("defaults are what searchDefaults reports, so they stay out of the URL", () => {
    const schema = z.object({ ...pagination(), sort: sortParam(["name"], "name") });
    expect(searchDefaults(schema)).toEqual({ page: 1, perPage: 20, sort: "name" });
    expect(searchDefaults(z.object(pagination({ perPage: 50 })))).toEqual({ page: 1, perPage: 50 });
  });

  test("junk from hand-edited URLs falls back; the page size is capped", () => {
    const schema = z.object(pagination({ maxPerPage: 100 }));
    expect(schema.parse({ page: "abc", perPage: 1000 })).toEqual({ page: 1, perPage: 20 });
    expect(schema.parse({ page: 0, perPage: -5 })).toEqual({ page: 1, perPage: 20 });
    expect(schema.parse({ page: 3, perPage: 100 })).toEqual({ page: 3, perPage: 100 });
  });
});
