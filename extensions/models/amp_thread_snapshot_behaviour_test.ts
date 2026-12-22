/**
 * Tests of what amp-thread-snapshot reads, compares and answers, with a fake
 * amp and an in-memory store. They go through the model method, as swamp does.
 *
 * @module
 */
import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.19";
import { type Amp, type AmpResult, realAmp } from "./_lib/amp.ts";
import { MAX_TITLE, shownTitle } from "./_lib/answer.ts";
import {
  behaviour,
  model,
  type Result,
  ResultSchema,
  RunArgsSchema,
  runWith,
  snapshotName,
} from "./amp_thread_snapshot.ts";

// ---- A fake Amp ------------------------------------------------------------

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const MIN = 60_000;
const DAY = 86_400_000;
const at = (ago: number) => new Date(NOW - ago).toISOString();
const tid = (n: number) =>
  `T-00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const url = (n: number) => `https://ampcode.com/threads/${tid(n)}`;

interface FakeThread {
  n: number;
  title?: string;
  /** What the search gives; left out, the search doesn't know the thread. */
  search?: string;
  /** What the list gives; left out, the list leaves the thread out. */
  list?: string;
  count?: number;
  tree?: string | null;
  archived?: boolean;
}

/** A thread both give, with the same time. */
const both = (
  n: number,
  updated: string,
  more: Partial<FakeThread> = {},
): FakeThread => ({ n, search: updated, list: updated, count: 3, ...more });

const ok = (body: unknown): AmpResult => ({
  code: 0,
  stdout: JSON.stringify(body),
  stderr: "",
});
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

/** Amp as tried on 2026-12-22: 500 a list page, 100 a search, the last before: wins. */
function fakeAmp(threads: FakeThread[], fail: Partial<AmpResult> = {}) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const amp: Amp = (command, args) => {
    calls.push({ command, args });
    if (fail.code !== undefined || fail.stdout !== undefined) {
      return Promise.resolve({ code: 0, stdout: "", stderr: "", ...fail });
    }
    // Without a limit the real search gives 20.
    const limit = args.includes("--limit")
      ? Number(value(args, "--limit"))
      : 20;
    if (command === "list") {
      const from = Number(value(args, "--offset"));
      const rows = threads.filter((t) =>
        t.list && (args.includes("--include-archived") || !t.archived)
      ).sort((a, b) => b.list!.localeCompare(a.list!));
      return Promise.resolve(ok(
        rows.slice(from, from + limit).map((t) => ({
          id: tid(t.n),
          title: t.title ?? `Thread ${t.n}`,
          updated: t.list,
          tree: t.tree ?? null,
          messageCount: t.count ?? 1,
        })),
      ));
    }
    const text = args[args.indexOf("--") + 1];
    const before = [...text.matchAll(/ before:(\S+)/g)].at(-1)?.[1];
    const words = text.split(" ").filter((w) => !w.includes(":"));
    const rows = threads.filter((t) =>
      t.search && (!before || t.search < before) &&
      (/archived:true/i.test(text) ? t.archived : !t.archived) &&
      words.every((w) => (t.title ?? "").includes(w))
    ).sort((a, b) => b.search!.localeCompare(a.search!));
    return Promise.resolve(ok(
      rows.slice(0, Math.min(limit, 100)).map((t) => ({
        id: tid(t.n),
        title: t.title ?? `Thread ${t.n}`,
        updatedAt: t.search,
      })),
    ));
  };
  return { amp, calls };
}

const encode = (text: string) => new TextEncoder().encode(text);

/** One model instance: its stored data stays between runs. */
function instance() {
  const files = new Map<string, Uint8Array>();
  const versions = new Map<string, number>();
  const calls: Array<{ command: string; args: string[] }> = [];
  const state = { failResult: false };
  const run = async (
    threads: FakeThread[],
    input: { days?: number; query?: string } = {},
    options: { now?: number; fail?: Partial<AmpResult> } = {},
  ): Promise<Result> => {
    const fake = fakeAmp(threads, options.fail);
    const original = behaviour.run;
    behaviour.run = async (args) => [
      await runWith(args, fake.amp, () => options.now ?? NOW),
    ];
    const written: Result[] = [];
    try {
      await model.methods.run.execute(RunArgsSchema.parse(input), {
        globalArgs: {},
        modelType: "type",
        modelId: "id",
        writeResource: (_spec, name, data) => {
          if (state.failResult) throw new Error("disk full");
          written.push(ResultSchema.parse(data));
          return Promise.resolve({ name });
        },
        createFileWriter: (_spec, name) => ({
          writeText: (text) => {
            files.set(name, encode(text));
            versions.set(name, (versions.get(name) ?? 0) + 1);
            return Promise.resolve({ name });
          },
        }),
        dataRepository: {
          getContent: (_type, _id, name) =>
            Promise.resolve(files.get(name) ?? null),
        },
      });
    } finally {
      behaviour.run = original;
      calls.push(...fake.calls);
    }
    return written[0];
  };
  return { run, files, versions, calls, state };
}

const ids = (threads: Array<{ id: string }>) => threads.map((t) => t.id);
const textOf = (r: Result) => r.items[0]?.text ?? "";

// ---- AC1: idle threads -----------------------------------------------------

Deno.test("AC1: lists threads idle for exactly the days or more, oldest first, with title, URL and last update", async () => {
  const r = await instance().run([
    both(1, at(7 * DAY - 1)),
    both(2, at(7 * DAY), { title: "On the day" }),
    both(3, at(30 * DAY), { title: "Oldest" }),
    both(4, at(MIN)),
  ]);
  assertEquals(ids(r.snapshot!.idle), [tid(3), tid(2)]);
  assertEquals(textOf(r).split("\n").slice(0, 3), [
    "2 threads idle for 7 days or more, oldest first:",
    `2026-11-22  Oldest  ${url(3)}`,
    `2026-12-15  On the day  ${url(2)}`,
  ]);
});

Deno.test("AC1: the days asked for are the days used", async () => {
  const threads = [both(1, at(8 * DAY)), both(2, at(15 * DAY))];
  const r = await instance().run(threads, { days: 14 });
  assertEquals(ids(r.snapshot!.idle), [tid(2)]);
  assertMatch(textOf(r), /^1 thread idle for 14 days or more/);
  const one = await instance().run(threads, { days: 1 });
  assertMatch(textOf(one), /^2 threads idle for 1 day or more/);
});

Deno.test("AC1: a thread the list leaves out is included, without count or tree", async () => {
  const r = await instance().run([
    both(1, at(9 * DAY), { count: 12, tree: "file:///work/repo" }),
    { n: 2, search: at(8 * DAY) },
  ]);
  assertEquals(
    r.snapshot!.idle.map((t) => [t.id, t.messageCount, t.tree]),
    [[tid(1), 12, "file:///work/repo"], [tid(2), null, null]],
  );
});

Deno.test("AC1: a thread only the list gives is included", async () => {
  const r = await instance().run([{ n: 1, list: at(9 * DAY), count: 2 }]);
  assertEquals(ids(r.snapshot!.idle), [tid(1)]);
});

Deno.test("AC1: the later of the two update times decides", async () => {
  const r = await instance().run([
    { n: 1, list: at(9 * DAY), search: at(2 * DAY), count: 1 },
    { n: 2, list: at(2 * DAY), search: at(9 * DAY), count: 1 },
    both(3, at(9 * DAY)),
  ]);
  assertEquals(ids(r.snapshot!.idle), [tid(3)]);
});

Deno.test("AC1: a list of more than 500 threads is read in full", async () => {
  const threads = Array.from(
    { length: 501 },
    (_, i): FakeThread => ({ n: i + 1, list: at(8 * DAY + i * MIN), count: 1 }),
  );
  const box = instance();
  const r = await box.run(threads);
  assertEquals(r.snapshot!.counts.threads, 501);
  assertEquals(
    box.calls.filter((c) => c.command === "list").map((c) =>
      value(c.args, "--offset")
    ),
    ["0", "500"],
  );
});

// ---- AC2: what changed -----------------------------------------------------

Deno.test("AC2: the first run says there is nothing to compare with", async () => {
  const r = await instance().run([both(1, at(9 * DAY))]);
  assertStringIncludes(
    textOf(r),
    "First snapshot, so there is nothing to compare with yet.",
  );
  assertEquals(r.snapshot!.previousTakenAt, null);
  assertEquals(r.snapshot!.counts.new, 0);
});

Deno.test("AC2: a second run lists new and updated threads, and keeps the ones gone", async () => {
  const box = instance();
  const old = both(9, at(20 * DAY));
  await box.run([old, both(1, at(DAY)), both(2, at(DAY)), both(3, at(DAY))]);
  const r = await box.run(
    [
      old,
      both(1, at(-MIN), { title: "Later" }),
      both(2, at(DAY), { count: 4, title: "More messages" }),
      both(4, at(-MIN), { title: "Brand new" }),
    ],
    {},
    { now: NOW + 5 * MIN },
  );
  assertEquals(ids(r.snapshot!.new), [tid(4)]);
  assertEquals(ids(r.snapshot!.updated), [tid(1), tid(2)]);
  assertEquals(ids(r.snapshot!.gone), [tid(3)]);
  assertEquals(textOf(r).split("\n").slice(2), [
    "1 new since the snapshot of 2026-12-22 12:00 UTC:",
    `2026-12-22  Brand new  ${url(4)}`,
    "2 updated since then:",
    `2026-12-22  Later  ${url(1)}`,
    `2026-12-21  More messages  ${url(2)}`,
    "No title is used more than once.",
  ]);
});

Deno.test("AC2: nothing changed is said so", async () => {
  const box = instance();
  const threads = [both(1, at(9 * DAY))];
  await box.run(threads);
  const text = textOf(await box.run(threads));
  assertStringIncludes(text, "None new since the snapshot of");
  assertStringIncludes(text, "None updated since then.");
});

Deno.test("AC2: a higher count is not an update when the list was behind or had none", async () => {
  const box = instance();
  const idle = both(9, at(9 * DAY));
  await box.run([
    idle,
    { n: 1, search: at(MIN), list: at(DAY), count: 3 },
    { n: 2, search: at(MIN) },
  ]);
  const r = await box.run([
    idle,
    both(1, at(MIN), { count: 5 }),
    both(2, at(MIN), { count: 5 }),
  ]);
  assertEquals(r.snapshot!.updated, []);
});

Deno.test("AC2: each run compares with the one just before", async () => {
  const box = instance();
  await box.run([both(1, at(9 * DAY))]);
  await box.run([both(1, at(9 * DAY)), both(2, at(MIN))]);
  const r = await box.run([both(1, at(9 * DAY)), both(2, at(MIN))]);
  assertEquals(r.snapshot!.new, []);
});

Deno.test("AC2: when the answer can't be written, what is new stays new", async () => {
  const box = instance();
  await box.run([both(1, at(9 * DAY))]);
  const next = [both(1, at(9 * DAY)), both(2, at(MIN))];
  box.state.failResult = true;
  await assertRejects(() => box.run(next), Error, "disk full");
  box.state.failResult = false;
  assertEquals(ids((await box.run(next)).snapshot!.new), [tid(2)]);
});

Deno.test("AC2: an unreadable snapshot is said so and replaced", async () => {
  const box = instance();
  const threads = [both(1, at(9 * DAY))];
  box.files.set(await snapshotName(""), encode('{"half":'));
  assertStringIncludes(
    textOf(await box.run(threads)),
    "The previous snapshot could not be read",
  );
  assertStringIncludes(textOf(await box.run(threads)), "None new since");
});

// ---- AC3: repeated titles --------------------------------------------------

Deno.test("AC3: titles the same but for case and outer spaces are repeats", async () => {
  const r = await instance().run([
    both(1, at(9 * DAY), { title: "Fix the build" }),
    both(2, at(MIN), { title: "  fix THE build " }),
    both(3, at(MIN), { title: "Fix the  build" }),
    both(4, at(MIN), { title: "" }),
    both(5, at(MIN), { title: " " }),
  ]);
  assertEquals(r.snapshot!.repeats.map((g) => ids(g.threads).sort()), [
    [tid(1), tid(2)],
  ]);
  const lines = textOf(r).split("\n");
  assertEquals(lines.at(-2), "Same title more than once:");
  assertMatch(lines.at(-1)!, /^fix the build: https:.+, https:.+$/i);
});

// ---- AC4: a query ----------------------------------------------------------

Deno.test("AC4: with a query, only threads matching it are listed and compared", async () => {
  const box = instance();
  const router = both(1, at(9 * DAY), { title: "router work", count: 7 });
  await box.run([router, both(2, at(9 * DAY), { title: "other" })], {
    query: "router",
  });
  const r = await box.run([
    router,
    both(2, at(-MIN), { title: "other" }),
    both(3, at(9 * DAY), { title: "router again" }),
    both(4, at(MIN), { title: "another" }),
  ], { query: "router" });
  assertEquals(ids(r.snapshot!.idle).sort(), [tid(1), tid(3)]);
  assertEquals(ids(r.snapshot!.new), [tid(3)]);
  assertEquals(r.snapshot!.updated, []);
  assertEquals(r.snapshot!.idle[0].messageCount !== null, true);
});

Deno.test("AC4: each query has its own snapshots, whatever its spacing", async () => {
  const box = instance();
  const threads = [both(1, at(9 * DAY), { title: "a b" })];
  await box.run(threads);
  assertEquals(
    (await box.run(threads, { query: "a b" })).snapshot!.previousTakenAt,
    null,
  );
  assertEquals(
    (await box.run(threads, { query: "  a \n b " })).snapshot!.previousTakenAt,
    at(0),
  );
  assertEquals([...box.versions.values()], [1, 2]);
});

Deno.test("AC4: my own unarchived threads are searched unless the query says otherwise", async () => {
  const cases: Array<[string, string, boolean]> = [
    ["", "author:me archived:false", false],
    ["repo:x", "author:me archived:false repo:x", false],
    ["author:alex x", "archived:false author:alex x", false],
    ["Archived:TRUE x", "author:me Archived:TRUE x", true],
    ["AUTHOR:alex ARCHIVED:false", "AUTHOR:alex ARCHIVED:false", true],
    [
      '"see author:alex archived:true"',
      'author:me archived:false "see author:alex archived:true"',
      false,
    ],
    ["-x", "author:me archived:false -x", false],
    [
      "-author:alex -archived:false",
      "author:me archived:false -author:alex -archived:false",
      false,
    ],
  ];
  for (const [query, text, archived] of cases) {
    const fake = fakeAmp([]);
    await runWith({ days: 7, query }, fake.amp, () => NOW);
    const search = fake.calls.find((c) => c.command === "search")!.args;
    assertEquals(search.slice(-2), ["--", text]);
    const list = fake.calls.find((c) => c.command === "list")!.args;
    assertEquals(list.includes("--include-archived"), archived, query);
  }
});

Deno.test("AC4: a query Amp would misread is refused before amp is called", async () => {
  for (
    const query of [
      "archived:maybe",
      "ARCHIVED:maybe",
      "archived:",
      'archived:"true"',
      "author: alex",
      'say "hello',
    ]
  ) {
    const fake = fakeAmp([]);
    await assertRejects(
      () => runWith({ days: 7, query }, fake.amp, () => NOW),
      Error,
      "The query",
    );
    assertEquals(fake.calls, [], query);
  }
});

Deno.test("AC4: more than 100 matches are read in steps by day", async () => {
  const threads = Array.from(
    { length: 250 },
    (_, i): FakeThread => ({ n: i + 1, search: at(i * DAY / 20) }),
  );
  const box = instance();
  const r = await box.run(threads, { query: "is:x" });
  assertEquals(r.snapshot!.counts.threads, 250);
  assertEquals(r.snapshot!.partial, false);
  const asked = box.calls.filter((c) => c.command === "search")
    .map((c) => c.args.at(-1)!.split("is:x")[1]);
  assertEquals(asked[0], "");
  assert(asked.slice(1).every((a) => /^ before:\d{4}-\d\d-\d\d$/.test(a)));
});

Deno.test("AC4: a before: in the query still holds past the first 100", async () => {
  // Amp takes the last before:, so ours alone would let newer threads back in.
  const threads = Array.from(
    { length: 200 },
    (_, i): FakeThread => ({ n: i + 1, search: at(i * DAY / 100) }),
  );
  const cut = at(DAY / 2);
  const r = await instance().run(threads, { query: `before:${cut}` });
  assertEquals(r.snapshot!.counts.threads, 149);
});

Deno.test("AC4: more than 100 on one day are marked partial, older ones still read, and none called gone", async () => {
  const busy = Array.from(
    { length: 130 },
    (_, i): FakeThread => ({ n: i + 1, search: at(DAY + i * 1000) }),
  );
  const old: FakeThread = { n: 999, search: at(9 * DAY) };
  const box = instance();
  await box.run([...busy, old, { n: 1000, search: at(9 * DAY) }], {
    query: "is:x",
  });
  const r = await box.run([...busy, old], { query: "is:x" });
  assertEquals(r.snapshot!.partial, true);
  assertEquals(ids(r.snapshot!.idle), [tid(999)]);
  assertEquals(r.snapshot!.gone, []);
  assertStringIncludes(textOf(r), "Amp did not return every thread");
  assertStringIncludes(textOf(r), "The previous snapshot was not complete");
});

// ---- AC5: nothing idle -----------------------------------------------------

Deno.test("AC5: nothing idle gives no items, and the rest is still kept", async () => {
  const box = instance();
  await box.run([both(1, at(DAY))]);
  const r = await box.run([both(1, at(DAY)), both(2, at(MIN))]);
  assertEquals(r.items, []);
  assertEquals(ids(r.snapshot!.new), [tid(2)]);
  assertEquals([...box.versions.values()], [2]);
  assertEquals((await instance().run([])).items, []);
});

// ---- AC6: read-only --------------------------------------------------------

Deno.test("AC6: amp is only ever asked to list and search threads", async () => {
  const source = await Deno.readTextFile(
    new URL("./_lib/amp.ts", import.meta.url),
  );
  assertEquals(source.match(/new Deno\.Command\(/g)?.length, 1);
  assertStringIncludes(source, 'args: ["threads", command, "--json", ...args]');
  assertStringIncludes(source, 'type AmpCommand = "list" | "search"');
  for (const file of ["_lib/read.ts", "_lib/compare.ts", "_lib/answer.ts"]) {
    const text = await Deno.readTextFile(new URL(file, import.meta.url));
    assertNotMatch(text, /Deno\.Command|\bfetch\(/, file);
  }
});

// ---- Failures --------------------------------------------------------------

Deno.test("a failing amp fails the run with its reason and keeps no snapshot", async () => {
  const cases: Array<[Partial<AmpResult>, string]> = [
    [
      { code: 1, stderr: "\x1b[31mNot signed in\x1b[0m\nmore" },
      "Not signed in",
    ],
    [{ code: null, stderr: "amp was not found on the PATH" }, "not found"],
    [{ stdout: "Welcome to Amp" }, "expected list"],
    [{ stdout: '{"threads":[]}' }, "expected list"],
    [{
      stdout: JSON.stringify([{
        id: "../x",
        title: "",
        updated: at(0),
        updatedAt: at(0),
      }]),
    }, "expected list"],
  ];
  for (const [fail, message] of cases) {
    const box = instance();
    const error = await assertRejects(
      () => box.run([], {}, { fail }),
      Error,
      message,
    );
    assert(!error.message.includes("\x1b"));
    assertEquals(box.files.size, 0);
  }
});

Deno.test("a slow amp is stopped at the deadline", async () => {
  const signals: AbortSignal[] = [];
  const slow: Amp = (_command, _args, signal) => {
    signals.push(signal);
    return new Promise((resolve) =>
      signal.addEventListener(
        "abort",
        () => resolve({ code: null, stdout: "", stderr: "stopped" }),
      )
    );
  };
  await assertRejects(
    () => runWith({ days: 7, query: "" }, slow, () => NOW, 20),
    Error,
    "did not answer within",
  );
  assert(signals.length === 2 && signals.every((s) => s.aborted));
});

// ---- The real caller, with a stand-in amp -----------------------------------

async function withAmp(script: string | null, body: () => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const path = Deno.env.get("PATH") ?? "";
  try {
    if (script !== null) {
      await Deno.writeTextFile(`${dir}/amp`, `#!/bin/sh\n${script}\n`, {
        mode: 0o755,
      });
    }
    Deno.env.set("PATH", script === null ? dir : `${dir}:${path}`);
    await body();
  } finally {
    Deno.env.set("PATH", path);
    await Deno.remove(dir, { recursive: true });
  }
}
const never = () => new AbortController().signal;

Deno.test("the real caller passes arguments as they are and gives the exit code", async () => {
  await withAmp(
    'for a in "$@"; do echo "[$a]"; done; echo oops >&2; exit 3',
    async () => {
      const out = await realAmp("search", ["--", '$(x) "y"; z'], never());
      assertEquals(out, {
        code: 3,
        stdout: '[threads]\n[search]\n[--json]\n[--]\n[$(x) "y"; z]\n',
        stderr: "oops\n",
      });
    },
  );
});

Deno.test("the real caller says when amp is not on the PATH", async () => {
  await withAmp(null, async () => {
    const out = await realAmp("list", [], never());
    assertEquals([out.code, out.stderr], [
      null,
      "amp was not found on the PATH",
    ]);
  });
});

Deno.test("the real caller stops amp, even when a child holds its output open", async () => {
  await withAmp("sleep 3 & sleep 3", async () => {
    const started = performance.now();
    const out = await realAmp("list", [], AbortSignal.timeout(200));
    assertEquals(out.code, null);
    assert(performance.now() - started < 2_000);
  });
});

// ---- The answer ------------------------------------------------------------

Deno.test("a long answer is one item with every thread and all four sections", async () => {
  const idle = Array.from(
    { length: 97 },
    (_, i) => both(i + 1, at((10 + i) * DAY), { title: `Old ${i % 96}` }),
  );
  const box = instance();
  await box.run([...idle, both(200, at(DAY))]);
  const r = await box.run([...idle, both(200, at(MIN)), both(201, at(MIN))]);
  assertEquals(r.items.length, 1);
  const text = textOf(r);
  for (const t of idle) assertStringIncludes(text, url(t.n));
  for (
    const part of [
      "97 threads idle for 7 days",
      "1 new since",
      "1 updated since then:",
      "Same title more than once:",
    ]
  ) assertStringIncludes(text, part);
});

Deno.test("titles are shown on one line, cut, and stored as they are", async () => {
  const title = `a\nb\x1b[31m\u202e${"x".repeat(100)} \${{ vault.get(v, k) }}`;
  const box = instance();
  const r = await box.run([both(1, at(9 * DAY), { title })]);
  assertEquals(r.snapshot!.idle[0].title, title);
  // deno-lint-ignore no-control-regex
  assertNotMatch(textOf(r).split("\n")[1], /[\x00-\x1f\u202e]/);
  assertEquals([...shownTitle(title)].length, MAX_TITLE);
  assertEquals(shownTitle("\u200b \n"), "(no title)");
  const kept = new TextDecoder().decode(box.files.values().next().value);
  assertEquals(JSON.parse(kept).threads[0].title, title);
});

Deno.test("days below 0 are refused", () => {
  assertEquals(RunArgsSchema.safeParse({ days: -1 }).success, false);
  assertEquals(RunArgsSchema.safeParse({ days: 0 }).success, true);
});
