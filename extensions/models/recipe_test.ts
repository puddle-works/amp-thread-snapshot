/**
 * Tests of the recipe's pattern and tag: what it answers, what it leaves
 * alone, and the days it passes on.
 *
 * @module
 */
import { assertEquals, assertMatch } from "jsr:@std/assert@1.0.19";
import { parse } from "jsr:@std/yaml@1.0.10";

const file = new URL(
  "../../workflows/workflow-amp-thread-snapshot-recipe.yaml",
  import.meta.url,
);
const tag = JSON.parse(
  (parse(await Deno.readTextFile(file)) as {
    tags: { puddlerouterRecipe: string };
  }).tags.puddlerouterRecipe,
);
// As the recipe engine compiles it: the whole turn, in any letter case.
const pattern = new RegExp(`^(?:${tag.pattern})$`, "i");
const daysIn = (text: string) => pattern.exec(text)?.[1] ?? null;

Deno.test("the recipe answers both agreed phrases", () => {
  assertEquals(daysIn("amp threads idle for 7 days"), "7");
  assertEquals(daysIn("amp threads idle for 14 days"), "14");
  assertEquals(daysIn("Amp Threads idle for 1 day"), "1");
});

Deno.test("closing punctuation is allowed", () => {
  for (const end of ["", ".", "...", "?", "!", " ?", "?!"]) {
    assertEquals(daysIn(`amp threads idle for 7 days${end}`), "7", end);
  }
});

Deno.test("other sentences are left alone", () => {
  for (
    const text of [
      "amp threads idle",
      "amp threads idle for days",
      "amp threads idle for seven days",
      "amp threads idle for -7 days",
      "amp threads idle for 7.5 days",
      "amp threads idle for 7 weeks",
      "which amp threads idle for 7 days",
      "amp threads idle for 7 days and archive them",
    ]
  ) assertEquals(daysIn(text), null, text);
});

Deno.test("the recipe shows the answer's text, and the agreed empty answer", () => {
  assertEquals(tag.each, { path: "items", line: "{text}" });
  assertEquals(tag.template, "{lines}");
  assertEquals(tag.empty, "No thread has been idle that long.");
  assertEquals(tag.inputs, { days: { capture: 1, as: "int" } });
  assertMatch(tag.source.url, /093ca8cf-61f7-48af-adbb-9c6388c7ede2$/);
  assertEquals(tag.source.version, 1);
});
