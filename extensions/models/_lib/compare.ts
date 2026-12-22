/**
 * What a reading says: which threads are idle, which titles repeat, and what
 * changed since the previous snapshot of the same query.
 *
 * @module
 */
import type { Reading, Thread } from "./read.ts";

const DAY_MS = 86_400_000;
const time = (iso: string) => Date.parse(iso);

/** Threads that share one title. */
export interface Repeat {
  /** The title, as the first of them has it. */
  title: string;
  /** The threads, in the order they were read. */
  threads: Thread[];
}

/** What changed since the previous snapshot. */
export interface Changes {
  /** Threads the previous snapshot lacks. */
  new: Thread[];
  /** Threads with a later update time or more messages. */
  updated: Thread[];
  /** Threads only the previous snapshot has; empty when either is partial. */
  gone: Thread[];
}

/** Threads with no update for `days` × 24 hours or more, oldest first. */
export function idleThreads(reading: Reading, days: number): Thread[] {
  const limit = time(reading.takenAt) - days * DAY_MS;
  return reading.threads.filter((t) => time(t.updatedAt) <= limit)
    .sort((a, b) => time(a.updatedAt) - time(b.updatedAt));
}

/** Groups of threads whose titles are the same but for case and outer spaces. */
export function repeatedTitles(threads: Thread[]): Repeat[] {
  const groups = new Map<string, Thread[]>();
  for (const thread of threads) {
    const key = thread.title.trim().toLowerCase();
    if (key === "") continue;
    groups.set(key, [...groups.get(key) ?? [], thread]);
  }
  return [...groups.values()].filter((g) => g.length > 1)
    .map((g) => ({ title: g[0].title.trim(), threads: g }));
}

/** Whether `now` has moved on from `before`. */
function moved(before: Thread, now: Thread): boolean {
  if (time(now.updatedAt) > time(before.updatedAt)) return true;
  // The list runs behind the search. A count taken while it did may grow later
  // with nothing new in the thread.
  const upToDate = before.listUpdatedAt !== null &&
    time(before.listUpdatedAt) >= time(before.updatedAt);
  return upToDate && before.messageCount !== null &&
    now.messageCount !== null && now.messageCount > before.messageCount;
}

/** Compares a reading with the previous snapshot of the same query. */
export function changesSince(before: Reading, now: Reading): Changes {
  const old = new Map(before.threads.map((t) => [t.id, t]));
  const current = new Set(now.threads.map((t) => t.id));
  return {
    new: now.threads.filter((t) => !old.has(t.id)),
    updated: now.threads.filter((t) => {
      const was = old.get(t.id);
      return was !== undefined && moved(was, t);
    }),
    gone: before.partial || now.partial
      ? []
      : before.threads.filter((t) => !current.has(t.id)),
  };
}
