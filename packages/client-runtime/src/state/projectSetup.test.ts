import { describe, expect, it } from "vite-plus/test";

import {
  addPickedFolder,
  composeProjectInstructions,
  joinedProjectName,
  parseProjectInstructions,
  readRepositoryField,
  sharedParentFolder,
} from "./projectSetup.ts";

describe("project instructions", () => {
  const parts = {
    files: ["/home/me/projects/acme/files/brief.pdf"],
    text: "Start from main.\n\n- Open a pull request when it works.",
  };

  it("makes one text from the files and what was written, and takes it apart again", () => {
    const text = composeProjectInstructions(parts);
    expect(text).toBe(
      [
        "Files for this project:",
        "- /home/me/projects/acme/files/brief.pdf",
        "",
        "Start from main.",
        "",
        "- Open a pull request when it works.",
      ].join("\n"),
    );
    expect(parseProjectInstructions(text)).toEqual(parts);
  });

  it("needs nothing filled in", () => {
    expect(composeProjectInstructions({ files: [], text: "  " })).toBe("");
    expect(parseProjectInstructions("")).toEqual({ files: [], text: "" });
  });

  it("keeps an instruction someone wrote by hand whole", () => {
    const text = "What each repository is:\n- client: the app";
    expect(parseProjectInstructions(text)).toEqual({ files: [], text });
  });
});

it("names a joined project after its first repository, and never like an existing one", () => {
  const taken = new Set(["web + 2"]);
  const name = (names: string[]) => joinedProjectName(names, (candidate) => taken.has(candidate));
  expect(name(["api", "web", "worker"])).toBe("api + 2");
  expect(name(["web", "api", "worker"])).toBe("web + 2 (2)");
  expect(name(["web"])).toBe("web");
});

it("tells two repositories with one name apart by where they sit", () => {
  const picked = [
    { path: "/work/acme/web", name: "web" },
    { path: "/work/other/web", name: "web" },
    { path: "/work/acme/web", name: "web" },
  ].reduce(addPickedFolder, []);
  expect(picked).toEqual([
    { path: "/work/acme/web", name: "web" },
    { path: "/work/other/web", name: "web (other)" },
  ]);
});

it("tells a repository's name, a folder and a Git URL apart", () => {
  const read = (text: string) => readRepositoryField(text, "MacIntel");
  expect(read("handbook")).toEqual({ kind: "name" });
  expect(read("~/code/handbook")).toEqual({ kind: "folder" });
  expect(read("/srv/code")).toEqual({ kind: "folder" });
  const remoteUrl = "https://github.com/acme/handbook";
  expect(read(" github.com/acme/handbook ")).toEqual({ kind: "clone", remoteUrl });
  expect(read(`git clone ${remoteUrl}.git`)).toEqual({
    kind: "clone",
    remoteUrl: `${remoteUrl}.git`,
  });
  expect(read("git@github.com:acme/handbook.git")).toEqual({
    kind: "clone",
    remoteUrl: "git@github.com:acme/handbook.git",
  });
});

it("clones beside the project's other repositories", () => {
  expect(sharedParentFolder(["/work/acme/web", "/work/acme/api", "/work/other/tool"])).toBe(
    "/work/acme",
  );
  expect(sharedParentFolder(["/work/acme/web", "/work/other/api"])).toBeNull();
});
