import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  getAddProjectInitialQuery,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryPath,
} from "@t3tools/client-runtime/operations/projects";
import {
  filterFilesystemBrowseEntries,
  getFilesystemBrowsePath,
} from "@t3tools/client-runtime/state/filesystem";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  addPickedFolder,
  type PickedFolder,
  readRepositoryField,
  sharedParentFolder,
} from "@t3tools/client-runtime/state/project-setup";
import { appendBrowsePathSegment } from "@t3tools/client-runtime/state/projects";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { useGT, useMessages } from "gt-react";
import {
  CornerLeftUpIcon,
  FolderGit2Icon,
  FolderIcon,
  FolderPlusIcon,
  LinkIcon,
  PlusIcon,
  SearchIcon,
} from "lucide-react";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";

import { cn, newProjectId } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { silenceProjectCloneToasts } from "../../state/projectClones";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import { textDirection } from "../../textDirection";
import { getEnvironmentBrowsePlatform } from "../CommandPalette.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { resolveTrackedFolderInput } from "../settings/trackedFolders.logic";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Kbd } from "../ui/kbd";

const LISTED_NAMES = 5;
const LISTED_FOLDERS = 8;
const ICON_CLASS = "size-4 shrink-0 text-muted-foreground";

interface FieldOption {
  readonly key: string;
  readonly icon: ReactNode;
  readonly label: string;
  readonly detail?: string;
  /** Adds a repository, where the others go on to another list. */
  readonly adds: boolean;
  readonly choose: () => void;
}

/** One field that takes a repository's name, a folder or a Git URL, in the project's card. */
export function ProjectRepositoryField(props: {
  readonly project: EnvironmentProject;
  /** Resolves to whether the project has it now. */
  readonly onAdd: (folder: PickedFolder) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const { project } = props;
  const { environmentId } = project;
  const gt = useGT();
  const m = useMessages();
  const listId = useId();
  const projects = useProjects();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const platform = getEnvironmentBrowsePlatform(config?.environment.platform.os);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const startClone = useAtomCommand(sourceControlEnvironment.startProjectClone, {
    reportFailure: false,
  });
  const [query, setQuery] = useState("");
  const [highlighted, setHighlighted] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const tracked = project.trackedFolders ?? [];
  const isTracked = (path: string) => tracked.some((folder) => folder.path === path);
  const baseDirectory = getAddProjectInitialQuery(config?.settings.addProjectBaseDirectory);
  const change = (text: string) => {
    setQuery(text);
    setHighlighted(0);
    setError(null);
  };
  /** Named apart from a repository the project already has under the same name. */
  const add = async (folder: PickedFolder) => {
    const named = addPickedFolder(tracked, folder).at(-1) ?? folder;
    setBusy(true);
    const added = await props.onAdd(named);
    setBusy(false);
    if (added) change("");
  };

  const field = readRepositoryField(query, platform);
  const browsePath = getFilesystemBrowsePath(query, platform, canReadFiles);
  const isBrowsing = field.kind === "folder" && browsePath.isBrowsing;
  const browse = useEnvironmentQuery(
    isBrowsing && browsePath.directoryPath !== ""
      ? filesystemEnvironment.browse({
          environmentId,
          input: { partialPath: browsePath.directoryPath },
        })
      : null,
  );

  const nameOptions = (): ReadonlyArray<FieldOption> => {
    const needle = query.trim().toLowerCase();
    return [
      ...projects
        .filter(
          (candidate) =>
            candidate.environmentId === environmentId &&
            candidate.isScratch !== true &&
            candidate.archivedAt == null &&
            !joinsRepositories(candidate) &&
            !isTracked(candidate.workspaceRoot) &&
            (needle === "" ||
              candidate.title.toLowerCase().includes(needle) ||
              candidate.workspaceRoot.toLowerCase().includes(needle)),
        )
        .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, LISTED_NAMES)
        .map((candidate) => ({
          key: candidate.id,
          icon: <ProjectFavicon project={candidate} className="size-4 shrink-0" />,
          label: candidate.title,
          adds: true,
          choose: () => void add({ path: candidate.workspaceRoot, name: candidate.title }),
        })),
      {
        key: "folder",
        icon: <FolderPlusIcon aria-hidden className={ICON_CLASS} />,
        label: gt`Choose a folder…`,
        adds: false,
        choose: () => change(baseDirectory),
      },
    ];
  };
  const folderOptions = (): ReadonlyArray<FieldOption> => {
    const { visibleEntries, exactEntry } = filterFilesystemBrowseEntries(
      browse.data?.entries ?? [],
      browsePath.filterQuery,
    );
    const typed = resolveTrackedFolderInput({
      query,
      listedDirectoryPath: browse.data?.parentPath ?? null,
      exactEntryPath: exactEntry?.fullPath ?? null,
      platform,
      workspaceRoot: baseDirectory,
    });
    const parent = browsePath.canBrowseUp ? browsePath.parentPath : null;
    return [
      ...(typed === null ||
      typed === "ends-in-whitespace" ||
      isTracked(typed.path) ||
      query === baseDirectory
        ? []
        : [
            {
              key: "add",
              icon: <FolderGit2Icon aria-hidden className={ICON_CLASS} />,
              label: gt`Add ${{ name: typed.name }}`,
              detail: typed.path,
              adds: true,
              choose: () => void add(typed),
            },
          ]),
      ...(parent === null
        ? []
        : [
            {
              key: "up",
              icon: <CornerLeftUpIcon aria-hidden className={ICON_CLASS} />,
              label: gt`Up one folder`,
              adds: false,
              choose: () => change(parent),
            },
          ]),
      ...visibleEntries.slice(0, LISTED_FOLDERS).map((entry) => ({
        key: entry.fullPath,
        icon: <FolderIcon aria-hidden className={ICON_CLASS} />,
        label: entry.name,
        adds: false,
        choose: () => change(appendBrowsePathSegment(browsePath.directoryPath, entry.name)),
      })),
    ];
  };
  const cloneOption = (remoteUrl: string): FieldOption => {
    const ghqLayout = config?.settings.ghqCloneLayout === true;
    const name = getCloneDirectoryLeafName(remoteUrl, ghqLayout);
    // Beside the project's other repositories, where they share a folder.
    const parent = sharedParentFolder(tracked.map((folder) => folder.path)) ?? baseDirectory;
    const destinationPath = getCloneDestinationPath(
      parent,
      getCloneDirectoryPath(remoteUrl, ghqLayout),
    );
    return {
      key: "clone",
      icon: <LinkIcon aria-hidden className={ICON_CLASS} />,
      label: gt`Clone and add ${{ name }}`,
      detail: gt`Into ${{ folder: parent.replace(/(.)[\\/]$/, "$1") }}`,
      adds: true,
      choose: () =>
        void (async () => {
          setBusy(true);
          const projectId = newProjectId();
          // The card's row shows the progress.
          silenceProjectCloneToasts(scopeProjectRef(environmentId, projectId));
          const started = await startClone({
            environmentId,
            input: {
              projectId,
              title: name,
              createdAt: new Date().toISOString(),
              remoteUrl,
              destinationPath,
            },
          });
          if (started._tag === "Failure") {
            setBusy(false);
            setError(formatEnvironmentQueryError(started.cause, m));
            return;
          }
          await add({ path: started.value.cwd, name });
          props.onClose();
        })(),
    };
  };
  const options =
    field.kind === "clone"
      ? [cloneOption(field.remoteUrl)]
      : field.kind === "folder"
        ? folderOptions()
        : nameOptions();
  const activeIndex = Math.min(highlighted, options.length - 1);
  const note =
    error ??
    (field.kind !== "folder"
      ? field.kind === "name" && options.length === 1 && query.trim() !== ""
        ? gt`No match. Enter a folder or a Git URL.`
        : null
      : !canReadFiles
        ? gt`This connection cannot browse folders. Enter an absolute path.`
        : (browse.error ??
          (browse.data === null
            ? gt`Loading folders…`
            : browse.data.entries.length === 0
              ? gt`No folders in here.`
              : null)));

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (step !== 0 && options.length > 0) {
      event.preventDefault();
      setHighlighted((activeIndex + step + options.length) % options.length);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!busy) options[activeIndex]?.choose();
    } else if (event.key === "Escape") {
      // One step back at a time: out of the folders first, then out of the field.
      event.preventDefault();
      event.stopPropagation();
      if (query === "") props.onClose();
      else change("");
    }
  };

  return (
    <div className="mb-2 rounded-xl bg-black/[0.025] p-1 ring-1 ring-border dark:bg-white/[0.04]">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          autoFocus
          size="sm"
          type="text"
          autoComplete="off"
          spellCheck={false}
          role="combobox"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={options.length === 0 ? undefined : `${listId}-${activeIndex}`}
          aria-label={gt`Name, folder or Git URL`}
          placeholder={gt`Name, folder or Git URL`}
          dir="ltr"
          value={query}
          onChange={(event) => change(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
      </InputGroup>
      <div id={listId} role="listbox" aria-label={gt`Repositories to add`} className="mt-1">
        {options.map((option, index) => {
          const isActive = index === activeIndex;
          return (
            <div
              key={option.key}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={isActive}
              className={cn(
                "flex min-h-8 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1 text-left",
                isActive && "bg-black/[0.035] dark:bg-white/[0.08]",
              )}
              onMouseMove={() => setHighlighted(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (!busy) option.choose();
              }}
            >
              {option.icon}
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className="truncate text-sm font-medium text-foreground/85"
                  dir={textDirection(option.label)}
                >
                  {option.label}
                </span>
                {option.detail === undefined ? null : (
                  <span className="truncate text-xs text-muted-foreground" dir="ltr">
                    {option.detail}
                  </span>
                )}
              </span>
              {!isActive || !option.adds ? null : option.key === "clone" ? (
                <Kbd>↵</Kbd>
              ) : (
                <PlusIcon aria-hidden className={ICON_CLASS} />
              )}
            </div>
          );
        })}
      </div>
      {note === null ? null : (
        <p
          role={error === null ? "status" : "alert"}
          className={cn(
            "px-2.5 py-1 text-xs",
            error === null ? "text-muted-foreground" : "text-destructive-foreground",
          )}
        >
          {note}
        </p>
      )}
    </div>
  );
}
