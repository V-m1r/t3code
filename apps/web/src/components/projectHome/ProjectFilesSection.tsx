import { formatBytes } from "@t3tools/shared/formatBytes";
import { FileIcon, PlusIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useId, useRef } from "react";

import { PROJECT_FILE_MAX_BYTES } from "../../hooks/useProjectFiles";
import { textDirection } from "../../textDirection";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** Files the project keeps a copy of, for every thread to read. */
export function ProjectFilesSection(props: {
  /** Paths of the copies the project already has. */
  readonly kept: ReadonlyArray<string>;
  readonly onKeptChange: (kept: ReadonlyArray<string>) => void;
  readonly added: ReadonlyArray<File>;
  readonly onAddedChange: (added: ReadonlyArray<File>) => void;
}) {
  const { added, kept, onAddedChange, onKeptChange } = props;
  const gt = useGT();
  const inputRef = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const fileName = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
  const add = (files: ReadonlyArray<File>) => {
    const tooLarge = files.filter((file) => file.size > PROJECT_FILE_MAX_BYTES);
    if (tooLarge.length > 0) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Files can be up to ${{ size: formatBytes(PROJECT_FILE_MAX_BYTES) }}`,
          description: tooLarge.map((file) => file.name).join(", "),
        }),
      );
    }
    // Every copy lands in one folder, so a file replaces an earlier one with its name.
    const next = files.filter((file) => file.size <= PROJECT_FILE_MAX_BYTES);
    const names = new Set(next.map((file) => file.name));
    onAddedChange([...added.filter((file) => !names.has(file.name)), ...next]);
    onKeptChange(kept.filter((path) => !names.has(fileName(path))));
  };
  const row = (key: string, name: string, size: string | null, remove: () => void) => (
    <li key={key} className="flex h-10 items-center gap-2.5 ps-3 pe-2">
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate text-sm" dir={textDirection(name)}>
        {name}
      </span>
      {size === null ? null : (
        <span className="shrink-0 text-xs text-muted-foreground/70 tabular-nums">{size}</span>
      )}
      <Button
        type="button"
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Remove ${{ file: name }}`}
        onClick={remove}
      >
        <XIcon aria-hidden />
      </Button>
    </li>
  );
  return (
    <section aria-labelledby={headingId}>
      <div className="mb-1.5 flex min-h-7 items-center justify-between gap-3">
        <h3 id={headingId} className="text-sm font-medium">
          <T>Files</T>
        </h3>
        <Button type="button" size="xs" variant="outline" onClick={() => inputRef.current?.click()}>
          <PlusIcon aria-hidden />
          <T>Add files</T>
        </Button>
      </div>
      <input
        ref={inputRef}
        type="file"
        multiple
        tabIndex={-1}
        aria-label={gt`Add files`}
        className="sr-only"
        onChange={(event) => {
          add([...(event.currentTarget.files ?? [])]);
          event.currentTarget.value = "";
        }}
      />
      {kept.length + added.length === 0 ? null : (
        <ul className="divide-y divide-border/60 rounded-lg border border-border/60">
          {kept.map((path) =>
            row(path, fileName(path), null, () =>
              onKeptChange(kept.filter((entry) => entry !== path)),
            ),
          )}
          {added.map((file) =>
            row(`new:${file.name}`, file.name, formatBytes(file.size), () =>
              onAddedChange(added.filter((entry) => entry !== file)),
            ),
          )}
        </ul>
      )}
      <p className="mt-1.5 text-xs text-muted-foreground">
        <T>Copied into the project, so every thread can read them.</T>
      </p>
    </section>
  );
}
