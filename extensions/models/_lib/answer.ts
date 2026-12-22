/**
 * The answer in words: idle threads, then what is new and updated, then titles
 * that repeat.
 *
 * @module
 */
import type { Changes, Repeat } from "./compare.ts";
import type { Thread } from "./read.ts";

/** The most characters of a title the answer shows; the stored data has it all. */
export const MAX_TITLE = 70;

/** What the answer is made from. */
export interface Findings {
  /** The days without an update that make a thread idle. */
  days: number;
  /** The idle threads, oldest first. */
  idle: Thread[];
  /** When the previous snapshot was taken; null when there is none to compare with. */
  previousTakenAt: string | null;
  /** True when there was a previous snapshot that could not be read. */
  previousUnreadable: boolean;
  /** What changed since; null when nothing was compared. */
  changes: Changes | null;
  /** Threads that share a title. */
  repeats: Repeat[];
  /** True when Amp did not return every thread. */
  partial: boolean;
  /** True when it did not for the previous snapshot. */
  previousPartial: boolean;
}

/** A title on one line, without characters that could change how it is shown. */
export function shownTitle(title: string): string {
  const clean = title
    // deno-lint-ignore no-control-regex
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, " ")
    .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/\s+/g, " ").trim();
  if (clean === "") return "(no title)";
  const letters = [...clean];
  return letters.length > MAX_TITLE
    ? `${letters.slice(0, MAX_TITLE - 1).join("").trimEnd()}…`
    : clean;
}

const day = (iso: string) => new Date(iso).toISOString().slice(0, 10);
const minute = (iso: string) =>
  `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const line = (t: Thread) =>
  `${day(t.updatedAt)}  ${shownTitle(t.title)}  ${t.url}`;

/** The lines on what changed since the previous snapshot. */
function changeLines(f: Findings): string[] {
  if (f.previousUnreadable) {
    return [
      "The previous snapshot could not be read, so there is nothing to compare with.",
    ];
  }
  if (!f.changes || f.previousTakenAt === null) {
    return ["First snapshot, so there is nothing to compare with yet."];
  }
  const since = `since the snapshot of ${minute(f.previousTakenAt)}`;
  const { new: added, updated } = f.changes;
  return [
    ...(added.length > 0
      ? [`${added.length} new ${since}:`, ...added.map(line)]
      : [`None new ${since}.`]),
    ...(updated.length > 0
      ? [`${updated.length} updated since then:`, ...updated.map(line)]
      : ["None updated since then."]),
  ];
}

/** The whole answer, or null when no thread is idle that long. */
export function answerText(f: Findings): string | null {
  const n = f.idle.length;
  if (n === 0) return null;
  return [
    `${n} ${n === 1 ? "thread" : "threads"} idle for ${f.days} ${
      f.days === 1 ? "day" : "days"
    } or more, oldest first:`,
    ...f.idle.map(line),
    ...changeLines(f),
    ...(f.repeats.length > 0
      ? [
        "Same title more than once:",
        ...f.repeats.map((r) =>
          `${shownTitle(r.title)}: ${r.threads.map((t) => t.url).join(", ")}`
        ),
      ]
      : ["No title is used more than once."]),
    ...(f.partial
      ? [
        "Amp did not return every thread: more than 100 were updated on one day.",
      ]
      : []),
    ...(f.previousPartial
      ? [
        "The previous snapshot was not complete, so some of the new threads may only have been missed then.",
      ]
      : []),
  ].join("\n");
}
