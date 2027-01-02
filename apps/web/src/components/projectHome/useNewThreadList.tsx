import { isPickableProjectMember } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { joinedProjectName } from "@t3tools/client-runtime/state/project-setup";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import { joinsRepositories } from "@t3tools/shared/projectHome";
import { useGT } from "gt-react";
import { FolderGit2Icon } from "lucide-react";
import { type KeyboardEvent, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { isProjectNameTaken, useJoinProjects } from "../../hooks/useJoinProjects";
import { readProject, useJoinedProjectKeys, waitForProject } from "../../state/entities";
import {
  ADDON_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  type CommandPaletteSubmenuItem,
  ITEM_ICON_CLASS,
} from "../CommandPalette.logic";
import type { ProjectTick } from "./ProjectTicks";
import { useRunOn } from "./useRunOn";

/** What the New thread list starts with. */
export interface NewThreadListPreset {
  /** The unsent draft whose message moves to what is picked. */
  readonly draftId?: DraftId;
  /** A thread asked for a project of its own: what is ticked becomes one, and it moves there. */
  readonly threadRef?: ScopedThreadRef;
  /** The repository ticked from the start. */
  readonly tickedProjectRef?: ScopedProjectRef;
}

/** The repositories ticked in the New thread list. Two or more make a new project. */
function useProjectTicks(initial: () => ReadonlyArray<EnvironmentProject>) {
  const [ticked, setTicked] = useState(initial);
  const [added, setAdded] = useState<ReadonlyArray<EnvironmentProject>>([]);
  const machine = ticked[0]?.environmentId ?? null;
  const tickFor = (
    target: EnvironmentProject,
    name: string,
    members: ReadonlyArray<EnvironmentProject> = [target],
  ): ProjectTick | null => {
    // A project that already joins repositories is not one of them.
    if (joinsRepositories(target)) return null;
    const project =
      machine === null || target.environmentId === machine
        ? target
        : members.find(
            (member) => member.environmentId === machine && isPickableProjectMember(member),
          );
    const isTicked = project !== undefined && ticked.some((entry) => entry.id === project.id);
    return {
      name,
      ticked: isTicked,
      elsewhere: project === undefined,
      toggle: () => {
        if (project === undefined) return;
        setTicked((current) =>
          current.some((entry) => entry.id === project.id)
            ? current.filter((entry) => entry.id !== project.id)
            : [...current, project],
        );
      },
    };
  };
  return {
    ticked,
    tickFor,
    /** Added from this list, latest first. The list starts with them, so they are in sight. */
    added,
    /** After its own machine's ones: a project from another machine cannot join them. */
    add: (project: EnvironmentProject) => {
      setAdded((current) => [project, ...current.filter((entry) => entry.id !== project.id)]);
      setTicked((current) =>
        current.some(
          (entry) => entry.id === project.id || entry.environmentId !== project.environmentId,
        )
          ? current
          : [...current, project],
      );
    },
  };
}

/** The palette's New thread list, where several repositories can be ticked to make one project. */
export function useNewThreadList(preset: NewThreadListPreset | null, draftId: DraftId | null) {
  const gt = useGT();
  // A thread asked for a project of its own, so this list only makes one and starts no thread.
  const threadRef = preset?.threadRef ?? null;
  const { add, added, tickFor, ticked } = useProjectTicks(() => {
    const project = preset?.tickedProjectRef ? readProject(preset.tickedProjectRef) : null;
    return project === null ? [] : [project];
  });
  const joinedProjectKeys = useJoinedProjectKeys();
  const joinProjects = useJoinProjects();
  const runOn = useRunOn(ticked, threadRef === null);
  const [typedName, setTypedName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isJoining, setIsJoining] = useState(false);
  const [first] = ticked;
  const makesProject = first !== undefined && (ticked.length > 1 || threadRef !== null);
  const name =
    typedName ??
    joinedProjectName(
      ticked.map((project) => project.title),
      (candidate) =>
        first !== undefined &&
        isProjectNameTaken(runOn?.environmentId ?? first.environmentId, candidate),
    );

  const submit = async (palette: {
    /** Starts a thread in the only ticked project. */
    readonly openProject: (project: EnvironmentProject) => Promise<void>;
    /** Called first; what it returns closes the palette, unless it shows something else by then. */
    readonly captureClose: () => () => void;
  }) => {
    if (first === undefined || isJoining) return;
    if (!makesProject) {
      await palette.openProject(first);
      return;
    }
    if (name.trim() === "") return;
    const close = palette.captureClose();
    setIsJoining(true);
    setError(null);
    const failure = await joinProjects({
      projects: ticked,
      name: name.trim(),
      environmentId: runOn?.environmentId,
      draftId,
      threadRef,
    });
    setIsJoining(false);
    if (failure === null) close();
    else setError(failure);
  };

  return {
    /** The list only makes a project for a thread. */
    isForThread: threadRef !== null,
    tickedCount: ticked.length,
    /** The machine of the ticked projects, which others join. */
    environmentId: first?.environmentId ?? null,
    /** A project that joins repositories starts its threads itself, from its conversation. */
    pickable: <T extends { readonly targetProject: EnvironmentProject }>(
      entries: ReadonlyArray<T>,
    ): ReadonlyArray<T> =>
      entries.filter(
        ({ targetProject }) =>
          !joinedProjectKeys.has(`${targetProject.environmentId}:${targetProject.id}`),
      ),
    tickIn:
      (
        groups: ReadonlyMap<string, { readonly memberProjects: ReadonlyArray<EnvironmentProject> }>,
      ) =>
      (project: EnvironmentProject & { readonly displayName: string }) =>
        tickFor(
          project,
          project.displayName,
          groups.get(`${project.environmentId}:${project.id}`)?.memberProjects,
        ),
    /** The rows as listed: the projects added from here first. */
    arrange: (items: ReadonlyArray<CommandPaletteActionItem>): CommandPaletteActionItem[] => {
      const addedItems = added.flatMap((project) => {
        const value = `new-thread-in:${project.environmentId}:${project.id}`;
        return items.filter((item) => item.value === value);
      });
      return [...addedItems, ...items.filter((item) => !addedItems.includes(item))].map((item) => {
        const { tick } = item;
        return threadRef === null || !tick
          ? item
          : { ...item, keepOpen: true, run: async () => tick.toggle() };
      });
    },
    /** Beside the list's heading. */
    tickedLabel: ticked.length === 0 ? undefined : gt`${{ count: ticked.length }} ticked`,
    /**
     * A project added while others are ticked joins them in the list instead of opening. Resolves
     * to whether it did.
     */
    tickAdded: async (
      project: EnvironmentProject | ScopedProjectRef,
      showList: () => void,
    ): Promise<boolean> => {
      if (ticked.length === 0 && threadRef === null) return false;
      const synced =
        "id" in project ? project : await waitForProject(project, 3_000).catch(() => null);
      if (synced === null) return false;
      add(synced);
      showList();
      return true;
    },
    submit,
    /** Ticks or submits by key. Returns whether the key was the list's. */
    handleKey: (
      event: KeyboardEvent<HTMLInputElement>,
      palette: {
        readonly query: string;
        readonly hasModifier: boolean;
        readonly onSubmit: () => void;
        readonly readItem: () => CommandPaletteActionItem | CommandPaletteSubmenuItem | null;
      },
    ): boolean => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return false;
      const submits = event.key === "Enter" && palette.hasModifier && first !== undefined;
      // A space can start no project's name, so in an empty field it ticks, as in any list.
      const ticks =
        (event.key === "Enter" && event.shiftKey) ||
        (event.key === " " &&
          palette.query === "" &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey);
      if (!submits && !ticks) return false;
      // Base UI would otherwise also click the highlighted row.
      (event as typeof event & { preventBaseUIHandler?: () => void }).preventBaseUIHandler?.();
      event.preventDefault();
      event.stopPropagation();
      if (submits) {
        palette.onSubmit();
        return true;
      }
      const item = palette.readItem();
      if (item?.kind === "action" && !event.repeat) item.tick?.toggle();
      // The next name typed replaces this one.
      event.currentTarget.select();
      return true;
    },
    /** The new project's name; null while the ticked ones make a thread. */
    name: makesProject ? name : null,
    changeName: (next: string) => {
      setTypedName(next);
      setError(null);
    },
    /** Set with several machines that can run it. */
    runOn:
      makesProject && runOn !== null
        ? {
            ...runOn,
            onChange: (environmentId: EnvironmentId) => {
              runOn.onChange(environmentId);
              setError(null);
            },
          }
        : null,
    error,
    submitLabel: makesProject ? gt`New project from ${{ count: ticked.length }}` : gt`New thread`,
    isSubmitDisabled:
      first === undefined ||
      isJoining ||
      (makesProject && (name.trim() === "" || runOn?.blocked === true)),
  };
}

export type NewThreadList = ReturnType<typeof useNewThreadList>;

/** The palette's way into the list, to tick the repositories of a new project. */
export const newJoinedProjectItem = (
  gt: ReturnType<typeof useGT>,
  list: CommandPaletteGroup,
): CommandPaletteSubmenuItem => ({
  kind: "submenu",
  value: "action:new-project",
  searchTerms: ["new project", "create project", "several repositories", "multi repo", "join"],
  title: gt`New project from several repositories`,
  icon: <FolderGit2Icon className={ITEM_ICON_CLASS} />,
  addonIcon: <FolderGit2Icon className={ADDON_ICON_CLASS} />,
  groups: [list],
});
