import { expect, it } from "vite-plus/test";

import { reportLine } from "./reportLine.ts";

it("reads the first sentence of a reply as plain text", () => {
  expect(reportLine("## **Image worker** failed, trying `once` more\n\nDetails")).toBe(
    "Image worker failed, trying once more",
  );
  expect(reportLine("- See [#412](https://github.com/acme/api/pull/412) and *merge* it")).toBe(
    "See #412 and merge it",
  );
  // A name with underscores is not emphasis.
  expect(reportLine("Renamed snake_case_name in the API")).toBe(
    "Renamed snake_case_name in the API",
  );
});

it("skips what says nothing on one line", () => {
  expect(reportLine("```sh\nnpm test\n```\n\n| a | b |\n---\n![shot](a.png)\nAll green.")).toBe(
    "All green.",
  );
  expect(reportLine("---")).toBe("");
});
