import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import * as Tar from "tar";

import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";
import { invalidName, MAX_ENTRIES } from "./HandoffScratch.ts";

/** What a project folder holds that can travel, and how much it leaves out. */
export interface ProjectFolderFiles {
  /** Relative to the folder, `/`-separated, folders before what they hold. */
  readonly paths: ReadonlyArray<string>;
  readonly count: number;
  readonly bytes: number;
  readonly skipped: number;
  /** Over what one move carries, so none travel. */
  readonly tooLarge: boolean;
}

const isPrivateName = (name: string) => name === ".env" || name.startsWith(".env.");

/**
 * The files of a project's own folder. Repositories, links, `.env` files, installed packages and
 * ignored files stay: each has its own way there, or none.
 */
export const projectFiles = Effect.fn("HandoffScratch.projectFiles")(function* (
  root: string,
  /** Folders of the project inside it, which travel as repositories. */
  trackedFolders: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tracked = new Set(trackedFolders.map((folder) => path.resolve(folder)));
  const paths: Array<string> = [];
  let count = 0;
  let bytes = 0;
  let skipped = 0;
  const pending = [{ dir: "", rules: PathFilter.empty }];
  while (pending.length) {
    const { dir, rules } = pending.pop()!;
    const entries = yield* fs
      .readDirectoryEntries(path.join(root, dir))
      .pipe(Effect.orElseSucceed(() => []));
    let ignored = rules;
    if (entries.some((entry) => entry.name === ".gitignore" && entry.type === "File")) {
      const text = yield* fs
        .readFileString(path.join(root, dir, ".gitignore"))
        .pipe(Effect.orElseSucceed(() => ""));
      ignored = PathFilter.concat(rules, IgnoreFile.gitignore(text, { scope: dir }));
    }
    for (const { name, type } of entries) {
      const relative = dir ? `${dir}/${name}` : name;
      const target = path.join(root, relative);
      const directory = type === "Directory";
      if (directory && (name === "node_modules" || tracked.has(target))) continue;
      if (
        name === ".git" ||
        name === ".DS_Store" ||
        PathFilter.excludes(ignored, relative, { directory })
      )
        continue;
      if (
        isPrivateName(name) ||
        invalidName(name) ||
        (!directory && type !== "File") ||
        (directory &&
          (yield* fs.exists(path.join(target, ".git")).pipe(Effect.orElseSucceed(() => true))))
      ) {
        skipped++;
        continue;
      }
      if (directory) {
        paths.push(relative);
        pending.push({ dir: relative, rules: ignored });
      } else {
        const info = yield* fs.lstat(target).pipe(Effect.option);
        // A second name of a file elsewhere would arrive as a copy that no longer follows it.
        if (info._tag === "None" || Option.getOrElse(info.value.nlink, () => 1) > 1) {
          skipped++;
          continue;
        }
        count++;
        bytes += Number(info.value.size);
        paths.push(relative);
      }
      if (bytes > MAX_HANDOFF_BUNDLE_BYTES || paths.length > MAX_ENTRIES) {
        return { paths: [], count, bytes, skipped, tooLarge: true } satisfies ProjectFolderFiles;
      }
    }
  }
  return { paths, count, bytes, skipped, tooLarge: false } satisfies ProjectFolderFiles;
});

/** Packs what `projectFiles` listed. */
export const packProjectFiles = Effect.fn("HandoffScratch.packProjectFiles")(
  function* (root: string, files: ProjectFolderFiles, outDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bundlePath = path.join(outDir, "project-files.tar");
    yield* Effect.tryPromise({
      try: () =>
        Tar.create(
          { cwd: root, file: bundlePath, noDirRecurse: true, portable: true, strict: true },
          ["./", ...files.paths.map((relative) => `./${relative}`)],
        ),
      catch: (cause) =>
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not pack the files in the project's folder. They changed meanwhile.",
          cause,
        }),
    });
    return { bundlePath, bundleBytes: Number((yield* fs.stat(bundlePath)).size) };
  },
  Effect.catchTags({
    PlatformError: (cause) =>
      Effect.fail(
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not read the files in the project's folder.",
          cause,
        }),
      ),
  }),
);

/**
 * Copies unpacked files into a project's folder. Nothing that is there is replaced: a file that
 * differs goes to `from-<machine>/`. Safe to repeat.
 */
export const mergeProjectFiles = Effect.fn("HandoffScratch.mergeProjectFiles")(function* (
  from: string,
  root: string,
  machine: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const beside: Array<string> = [];
  const isFree = (target: string) =>
    fs.lstat(target).pipe(
      Effect.as(false),
      Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound")),
    );
  const same = (left: string, right: string) =>
    Effect.zipWith(fs.readFile(left), fs.readFile(right), (one, other) =>
      Buffer.from(one).equals(Buffer.from(other)),
    ).pipe(Effect.orElseSucceed(() => false));
  /** Whether every folder on the way is a real folder here, or can be made. */
  const reachable = Effect.fnUntraced(function* (relative: string) {
    let folder = root;
    for (const segment of relative.split("/").slice(0, -1)) {
      folder = path.join(folder, segment);
      const info = yield* fs.lstat(folder).pipe(Effect.option);
      if (info._tag === "None") return true;
      if (info.value.type !== "Directory") return false;
    }
    return true;
  });
  /** Writes under a new name first, so a cut-off copy never looks like the file. */
  const place = Effect.fnUntraced(function* (source: string, target: string) {
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    const partial = `${target}.t3-arriving`;
    yield* fs.copyFile(source, partial);
    yield* fs
      .link(partial, target)
      .pipe(Effect.ensuring(fs.remove(partial, { force: true }).pipe(Effect.ignore)));
  });
  for (const name of (yield* fs.readDirectory(from, { recursive: true })).toSorted()) {
    const relative = name.replaceAll("\\", "/");
    const source = path.join(from, relative);
    if ((yield* fs.lstat(source)).type !== "File") continue;
    const target = path.join(root, relative);
    if ((yield* reachable(relative)) && (yield* isFree(target))) {
      yield* place(source, target);
      continue;
    }
    if (yield* same(source, target)) continue;
    for (let attempt = 1; ; attempt++) {
      const other = path.join(
        root,
        `from-${machine}${attempt === 1 ? "" : `-${attempt}`}`,
        relative,
      );
      if (yield* isFree(other)) {
        yield* place(source, other);
        beside.push(relative);
        break;
      }
      if (yield* same(source, other)) break;
    }
  }
  return beside;
});
