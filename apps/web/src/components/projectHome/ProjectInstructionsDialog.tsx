import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  composeProjectInstructions,
  parseProjectInstructions,
} from "@t3tools/client-runtime/state/project-setup";
import { PROJECT_INSTRUCTIONS_MAX_LENGTH } from "@t3tools/contracts/project";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { projectFilePath, useCopyProjectFiles } from "../../hooks/useProjectFiles";
import { useProject } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { formatEnvironmentQueryError } from "../../state/query";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Textarea } from "../ui/textarea";
import { ProjectFilesSection } from "./ProjectFilesSection";
import {
  closeProjectInstructions,
  useProjectInstructionsRequest,
} from "./projectInstructionsStore";

const NO_FILES: ReadonlyArray<File> = [];

export function ProjectInstructionsDialogHost() {
  const request = useProjectInstructionsRequest((state) => state.request);
  const project = useProject(request?.projectRef ?? null);
  if (request === null || project === null) return null;
  const close = () => closeProjectInstructions(request);
  return (
    <DialogWindow key={`${project.environmentId}:${project.id}`} onWindowClosed={close}>
      <ProjectInstructionsDialog project={project} close={close} />
    </DialogWindow>
  );
}

/** What every agent in a project is told, and the files it can read. */
function ProjectInstructionsDialog(props: {
  readonly project: EnvironmentProject;
  readonly close: () => void;
}) {
  const { close, project } = props;
  const gt = useGT();
  const m = useMessages();
  const updateProject = useOrchestrationCommand(projectEnvironment.update, {
    reportFailure: false,
  });
  const copyFiles = useCopyProjectFiles();
  const [saved] = useState(() => parseProjectInstructions(project.instructions ?? ""));
  const [text, setText] = useState(saved.text);
  const [keptFiles, setKeptFiles] = useState(saved.files);
  const [addedFiles, setAddedFiles] = useState(NO_FILES);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    const result = await updateProject({
      environmentId: project.environmentId,
      input: {
        projectId: project.id,
        instructions: composeProjectInstructions({
          files: [
            ...keptFiles,
            ...addedFiles.map((file) => projectFilePath(project.workspaceRoot, file.name)),
          ],
          text,
        }),
      },
    });
    if (result._tag === "Success") {
      await copyFiles(project.environmentId, project.workspaceRoot, addedFiles);
      close();
      return;
    }
    setBusy(false);
    setFailure(formatEnvironmentQueryError(result.cause, m));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogPopup>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>{gt`Instructions for ${{ project: project.title }}`}</DialogTitle>
            <DialogDescription>
              <T>Sent to every agent in the project.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <Textarea
              aria-label={gt`Instructions`}
              autoFocus
              maxLength={PROJECT_INSTRUCTIONS_MAX_LENGTH}
              placeholder={gt`Which branch to start from, how to check the work, when to open a pull request`}
              value={text}
              onChange={(event) => setText(event.currentTarget.value)}
            />
            <ProjectFilesSection
              kept={keptFiles}
              onKeptChange={setKeptFiles}
              added={addedFiles}
              onAddedChange={setAddedFiles}
            />
            {failure === null ? null : (
              <p role="alert" className="text-sm text-destructive-foreground">
                {failure}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy}>
              <T>Save changes</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
