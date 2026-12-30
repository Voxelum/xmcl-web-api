import assert from "node:assert/strict";
import { splitMarkdownIfLengthLargerThanWindow } from "./markdown.ts";

Deno.test("an oversized first Markdown section stays in a single chunk", () => {
  const section = "## Big\n" + "x".repeat(10);
  const chunks = splitMarkdownIfLengthLargerThanWindow(section, 5);
  assert.deepEqual(chunks, [section]);
});

Deno.test("empty Markdown produces no chunks", () => {
  assert.deepEqual(splitMarkdownIfLengthLargerThanWindow(""), []);
});

Deno.test("Markdown sections that exactly fill the window stay together", () => {
  const first = "## A\n";
  const second = "## B\n";
  const last = "## C\ntext";
  const markdown = first + second + last;
  const chunks = splitMarkdownIfLengthLargerThanWindow(
    markdown,
    first.length + second.length,
  );
  assert.deepEqual(chunks, [first + second, last]);
  assert.equal(chunks.join(""), markdown);
});
