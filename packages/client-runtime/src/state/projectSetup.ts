import type { ProjectTrackedFolder } from "@t3tools/contracts/project";
import { cloneUrlProtocol } from "@t3tools/shared/cloneUrl";

import { normalizePastedCloneUrl } from "../operations/projects.ts";
import { isFilesystemBrowseQuery } from "./projects.ts";

const FILES_HEADING = "Files for this project:";

/** The parts of a project's setup that agents read together, as its one instruction. */
export interface ProjectInstructionParts {
  /** Absolute paths of the files copied into the project. */
  readonly files: ReadonlyArray<string>;
  readonly text: string;
}

export function composeProjectInstructions(parts: ProjectInstructionParts): string {
  return [
    parts.files.length === 0
      ? ""
      : [FILES_HEADING, ...parts.files.map((file) => `- ${file}`)].join("\n"),
    parts.text.trim(),
  ]
    .filter((block) => block !== "")
    .join("\n\n");
}

/** Takes a composed instruction apart again; anything written another way stays in `text`. */
export function parseProjectInstructions(instructions: string): ProjectInstructionParts {
  const lines = instructions.trim().split("\n");
  const files: string[] = [];
  let index = 0;
  if (lines[0] === FILES_HEADING) {
    for (index = 1; lines[index]?.startsWith("- "); index += 1) files.push(lines[index]!.slice(2));
    while (lines[index] === "") index += 1;
  }
  return { files, text: lines.slice(index).join("\n") };
}

/** A repository or folder to track, under the name agents know it by. */
export type PickedFolder = Pick<ProjectTrackedFolder, "path" | "name">;

/** Agents tell a project's repositories apart by name, so a second "web" says where it sits. */
export function addPickedFolder(
  picked: ReadonlyArray<PickedFolder>,
  folder: PickedFolder,
): ReadonlyArray<PickedFolder> {
  if (picked.some((entry) => entry.path === folder.path)) return picked;
  const parent = folder.path.split(/[\\/]/).filter(Boolean).at(-2);
  const taken = picked.some((entry) => entry.name === folder.name) && parent !== undefined;
  return [
    ...picked,
    { path: folder.path, name: taken ? `${folder.name} (${parent})` : folder.name },
  ];
}

/** A name for the project that joins these, which the user can change: "web", "web + 2". */
export function joinedProjectName(
  names: ReadonlyArray<string>,
  isTaken: (name: string) => boolean,
): string {
  const [first] = names;
  if (first === undefined) return "";
  const base = names.length === 1 ? first : `${first} + ${names.length - 1}`;
  let name = base;
  for (let count = 2; isTaken(name); count += 1) name = `${base} (${count})`;
  return name;
}

/** A Git address as people paste it, without its scheme: github.com/acme/web. */
const HOST_AND_REPOSITORY = /^[\w-]+(?:\.[\w-]+)+(?::\d+)?\/[^\s/]+\/\S+$/;

export type RepositoryFieldInput =
  | { readonly kind: "name" }
  | { readonly kind: "folder" }
  | { readonly kind: "clone"; readonly remoteUrl: string };

/** What someone typed where a repository is added: a name to look for, a folder or a Git URL. */
export function readRepositoryField(text: string, platform: string): RepositoryFieldInput {
  const trimmed = text.trim();
  if (isFilesystemBrowseQuery(trimmed, platform)) return { kind: "folder" };
  const remoteUrl = normalizePastedCloneUrl(
    HOST_AND_REPOSITORY.test(trimmed) ? `https://${trimmed}` : trimmed,
  );
  return cloneUrlProtocol(remoteUrl) === null ? { kind: "name" } : { kind: "clone", remoteUrl };
}

/** Where a project's repositories sit: the folder most of them share, if two or more do. */
export function sharedParentFolder(paths: ReadonlyArray<string>): string | null {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const parent = path.replace(/[\\/][^\\/]+[\\/]?$/, "");
    if (parent !== "" && parent !== path) counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  const [best] = [...counts].sort((left, right) => right[1] - left[1]);
  return best !== undefined && best[1] > 1 ? best[0] : null;
}
