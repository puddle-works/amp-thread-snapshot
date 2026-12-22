/**
 * Reads the person's Amp threads with the amp CLI: the list, which has message
 * counts and workspace trees, and the search, which knows threads the list
 * leaves out and later update times. Nothing here changes a thread.
 *
 * @module
 */
import { z } from "npm:zod@4";
import type { Amp, AmpCommand } from "./amp.ts";

/** One thread, as a snapshot keeps it. */
export const ThreadSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  updatedAt: z.iso.datetime({ offset: true }).describe(
    "The later of the update times the list and the search gave",
  ),
  listUpdatedAt: z.iso.datetime({ offset: true }).nullable().describe(
    "The list's own update time; null when the list leaves the thread out",
  ),
  messageCount: z.number().int().nullable().describe(
    "Null when the list leaves the thread out",
  ),
  tree: z.string().nullable().describe(
    "The workspace tree, when Amp gives one",
  ),
});
/** One thread, as a snapshot keeps it. */
export type Thread = z.infer<typeof ThreadSchema>;

/** What one run saw. This is what is stored as the snapshot. */
export const ReadingSchema = z.object({
  query: z.string().describe("The query, with its spacing made even"),
  takenAt: z.iso.datetime(),
  partial: z.boolean().describe(
    "True when more threads changed on one day than Amp's search returns",
  ),
  threads: z.array(ThreadSchema),
});
/** What one run saw. */
export type Reading = z.infer<typeof ReadingSchema>;

/** How long all the amp calls of one run may take together. */
export const DEADLINE_MS = 7_000;
/** The most threads one list call returns. */
export const LIST_PAGE = 500;
/** The most threads one search returns, whatever limit is asked. */
export const SEARCH_PAGE = 100;

const DAY_MS = 86_400_000;
const time = (iso: string) => Date.parse(iso);
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const id = z.string().regex(
  /^T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
);
const title = z.string().nullish().transform((t) => t ?? "");
const ListRows = z.array(z.object({
  id,
  title,
  updated: z.iso.datetime({ offset: true }),
  messageCount: z.number().int().nullish().transform((n) => n ?? null),
  tree: z.string().nullish().transform((t) => t ?? null),
}));
const SearchRows = z.array(z.object({
  id,
  title,
  updatedAt: z.iso.datetime({ offset: true }),
}));

/** The query with outer spaces gone and inner runs of them made one. */
export function evenQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ");
}

/**
 * The text to search for: my unarchived threads, unless the query has an
 * `author:` or `archived:` filter of its own. Refuses what Amp would take
 * without a word and answer with other threads than asked.
 */
export function searchText(
  query: string,
): { text: string; includeArchived: boolean } {
  if ((query.match(/"/g) ?? []).length % 2 === 1) {
    throw new Error("The query has a double quote that is never closed.");
  }
  // Text inside quotes is a phrase to look for, never a filter.
  const bare = query.replace(/"[^"]*"/g, '""');
  const values = (name: string) =>
    [...bare.matchAll(new RegExp(`(?:^|\\s)${name}:(\\S*)`, "gi"))]
      .map((m) => m[1].toLowerCase());
  const authors = values("author");
  const archived = values("archived");
  if (authors.includes("")) {
    throw new Error("The query's author: filter names no one.");
  }
  if (archived.some((v) => v !== "true" && v !== "false")) {
    throw new Error("The query's archived: filter must be true or false.");
  }
  const text = [
    ...(authors.length === 0 ? ["author:me"] : []),
    ...(archived.length === 0 ? ["archived:false"] : []),
    ...(query === "" ? [] : [query]),
  ].join(" ");
  return { text, includeArchived: archived.length > 0 };
}

/** One line of what amp said, safe to show. */
function firstLine(text: string): string {
  const line = text.split("\n").map((l) =>
    // deno-lint-ignore no-control-regex
    l.replace(/\x1b\[[0-9;]*m/g, "").replace(/[\x00-\x1f\x7f]/g, " ").trim()
  ).find((l) => l !== "") ?? "it gave no reason";
  return line.slice(0, 200);
}

/** Reads every thread the query asks for, or fails with the reason. */
export async function readThreads(
  query: string,
  amp: Amp,
  now: () => number = Date.now,
  deadlineMs = DEADLINE_MS,
): Promise<Reading> {
  const even = evenQuery(query);
  const { text, includeArchived } = searchText(even);
  const takenAt = new Date(now()).toISOString();
  const stop = new AbortController();
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    stop.abort();
  }, deadlineMs);

  const call = async <T>(
    command: AmpCommand,
    args: string[],
    rows: z.ZodType<T>,
  ): Promise<T> => {
    const out = await amp(command, args, stop.signal);
    if (late) {
      throw new Error(
        `amp did not answer within ${
          deadlineMs / 1000
        } seconds, so no snapshot was taken.`,
      );
    }
    if (out.code !== 0) {
      throw new Error(
        `amp threads ${command} failed, so no snapshot was taken: ${
          firstLine(out.stderr)
        }. Check that amp is installed and signed in.`,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(out.stdout);
    } catch {
      json = undefined;
    }
    const parsed = rows.safeParse(json);
    if (!parsed.success) {
      throw new Error(
        `amp threads ${command} gave something other than the expected list of threads, so no snapshot was taken.`,
      );
    }
    return parsed.data;
  };

  const list = async () => {
    const all = new Map<string, z.infer<typeof ListRows>[number]>();
    for (let offset = 0;; offset += LIST_PAGE) {
      const page = await call("list", [
        "--limit",
        String(LIST_PAGE),
        "--offset",
        String(offset),
        ...(includeArchived ? ["--include-archived"] : []),
      ], ListRows);
      for (const row of page) all.set(row.id, row);
      if (page.length < LIST_PAGE) return all;
    }
  };

  const search = async () => {
    const all = new Map<string, z.infer<typeof SearchRows>[number]>();
    let partial = false;
    let before = "";
    let newest = Infinity;
    for (;;) {
      const page = await call("search", [
        "--limit",
        String(SEARCH_PAGE),
        "--",
        before ? `${text} before:${before}` : text,
      ], SearchRows);
      for (const row of page) {
        // Our before: replaces one in the query, so hold to what that gave.
        if (time(row.updatedAt) <= newest && !all.has(row.id)) {
          all.set(row.id, row);
        }
      }
      if (page.length < SEARCH_PAGE) return { all, partial };
      const last = Math.min(...page.map((row) => time(row.updatedAt)));
      newest = Math.min(newest, last);
      let next = dayOf(last + DAY_MS);
      if (before && next >= before) {
        // A whole page from one day: Amp has no finer filter than a day.
        partial = true;
        next = dayOf(time(`${before}T00:00:00Z`) - DAY_MS);
      }
      before = next;
    }
  };

  try {
    const [listed, found] = await Promise.all([list(), search()]);
    const ids = even === ""
      ? new Set([...listed.keys(), ...found.all.keys()])
      : new Set(found.all.keys());
    const threads = [...ids].map((id): Thread => {
      const l = listed.get(id);
      const s = found.all.get(id);
      const later = l && s
        ? time(l.updated) > time(s.updatedAt) ? l.updated : s.updatedAt
        : l?.updated ?? s!.updatedAt;
      return {
        id,
        url: `https://ampcode.com/threads/${id}`,
        title: s?.title || l?.title || "",
        updatedAt: later,
        listUpdatedAt: l?.updated ?? null,
        messageCount: l?.messageCount ?? null,
        tree: l?.tree ?? null,
      };
    });
    return { query: even, takenAt, partial: found.partial, threads };
  } finally {
    clearTimeout(timer);
    // Ends the other call when one of them failed.
    stop.abort();
  }
}
