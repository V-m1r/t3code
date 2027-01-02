import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** `move-project:<id>` moves there at once. The others ask which project first. */
export type MoveMenuId =
  | "move-project"
  | `move-project:${string}`
  | "move-new-project"
  | "move-workspace";

export const isMoveMenuId = (action: string): boolean => action.startsWith("move-");

/**
 * A working thread keeps the entry: choosing a project says why it has to stop first. No targets
 * means the thread cannot move.
 */
export function buildMoveMenuItems(
  targets: ReadonlyArray<{ readonly id: string; readonly title: string }> | null | undefined,
  resolve: MessageResolver,
): ReadonlyArray<ContextMenuItem<MoveMenuId>> {
  if (targets == null) return [];
  return [
    {
      id: "move-project",
      label: resolve(msg("Move to project")),
      icon: "folder",
      children: [
        ...targets.map(({ id, title }) => ({ id: `move-project:${id}` as const, label: title })),
        {
          id: "move-new-project",
          label: resolve(msg("New project…")),
          separatorBefore: targets.length > 0,
        },
        { id: "move-workspace", label: resolve(msg("Another repository…")) },
      ],
    },
  ];
}
