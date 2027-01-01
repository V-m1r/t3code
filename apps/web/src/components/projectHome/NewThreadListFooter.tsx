import { T, useGT } from "gt-react";
import { FolderGit2Icon, FolderPlusIcon, LinkIcon, MonitorIcon, PlusIcon } from "lucide-react";
import { useId } from "react";

import { useEnvironmentMachines } from "../../state/environments";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import type { RunOn } from "./useRunOn";

function RunOnField({ runOn }: { readonly runOn: RunOn }) {
  const gt = useGT();
  const kinds = useEnvironmentMachines();
  const option = (machine: RunOn["machines"][number]) => (
    <span className="flex min-w-0 items-center gap-2">
      <EnvironmentMachineIcon
        aria-hidden
        kind={kinds.get(machine.environmentId) ?? "server"}
        className="size-4 shrink-0"
      />
      <span className="min-w-0 truncate" dir="auto">
        {machine.label}
      </span>
    </span>
  );
  const chosen = runOn.machines.find((machine) => machine.environmentId === runOn.environmentId);
  return (
    <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-1.5">
      <span className="min-w-20 shrink-0 text-xs text-muted-foreground">
        <T>Run on</T>
      </span>
      <div className="min-w-40 flex-1">
        <Select
          value={runOn.environmentId}
          onValueChange={(value) => {
            if (value !== null) runOn.onChange(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Run on`}>
            <SelectValue>{chosen === undefined ? null : option(chosen)}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {runOn.machines.map((machine) => (
              <SelectItem key={machine.environmentId} value={machine.environmentId}>
                {option(machine)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {runOn.note === null ? null : (
        <p className="w-full text-xs text-muted-foreground" dir="auto">
          {runOn.note}
        </p>
      )}
    </div>
  );
}

/** Under the New thread list: ways to add a project, and what the ticked ones become. */
export function NewThreadListFooter(props: {
  /** The new project's name; null while the ticked ones make a thread. */
  readonly name: string | null;
  readonly onNameChange: (name: string) => void;
  /** Set with several machines that can run it. */
  readonly runOn: RunOn | null;
  readonly error: string | null;
  readonly submitLabel: string;
  readonly submitShortcut: string;
  readonly disabled: boolean;
  readonly onSubmit: () => void;
  readonly onChooseFolder: () => void;
  readonly onClone: () => void;
  /** Missing where the machine has no folder for new projects. */
  readonly onNewRepository: (() => void) | undefined;
  /** Set with several machines: the entries above add to the current one. */
  readonly onOtherMachine: (() => void) | undefined;
}) {
  const gt = useGT();
  const nameId = useId();
  return (
    <>
      {props.name === null ? null : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-foreground/[0.07] px-4 py-3">
          <label htmlFor={nameId} className="min-w-20 shrink-0 text-xs text-muted-foreground">
            <T>Project name</T>
          </label>
          <div className="min-w-40 flex-1">
            <Input
              id={nameId}
              size="sm"
              autoComplete="off"
              value={props.name}
              aria-invalid={props.error === null ? undefined : true}
              onChange={(event) => props.onNameChange(event.currentTarget.value)}
              onFocus={(event) => event.currentTarget.select()}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                event.stopPropagation();
                if (!props.disabled) props.onSubmit();
              }}
            />
          </div>
          {props.runOn === null ? null : <RunOnField runOn={props.runOn} />}
          {props.error === null ? null : (
            <p role="alert" className="w-full text-xs text-destructive-foreground">
              {props.error}
            </p>
          )}
        </div>
      )}
      <div
        data-command-tall
        className="flex items-center justify-between gap-2 rounded-b-2xl border-t border-foreground/[0.07] bg-foreground/[0.025] px-3 py-2.5"
      >
        <Menu>
          <MenuTrigger render={<Button size="sm" variant="ghost-muted" />}>
            <PlusIcon aria-hidden />
            <T>Add project</T>
          </MenuTrigger>
          <MenuPopup align="start" side="bottom">
            <MenuItem onClick={props.onChooseFolder}>
              <FolderPlusIcon aria-hidden />
              {gt`Choose a folder…`}
            </MenuItem>
            <MenuItem onClick={props.onClone}>
              <LinkIcon aria-hidden />
              {gt`Clone a Git URL…`}
            </MenuItem>
            {props.onNewRepository === undefined ? null : (
              <MenuItem onClick={props.onNewRepository}>
                <FolderGit2Icon aria-hidden />
                {gt`New empty repository…`}
              </MenuItem>
            )}
            {props.onOtherMachine === undefined ? null : (
              <>
                <MenuSeparator />
                <MenuItem onClick={props.onOtherMachine}>
                  <MonitorIcon aria-hidden />
                  {gt`On another machine…`}
                </MenuItem>
              </>
            )}
          </MenuPopup>
        </Menu>
        <Button size="sm" disabled={props.disabled} onClick={props.onSubmit}>
          {props.submitLabel}
          <Kbd variant="on-primary" className="-me-1">
            {props.submitShortcut}
          </Kbd>
        </Button>
      </div>
    </>
  );
}
