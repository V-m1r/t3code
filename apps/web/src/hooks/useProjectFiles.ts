import { getCloneDestinationPath } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { projectEnvironment } from "../state/projects";
import { useAtomCommand } from "../state/use-atom-command";

const PROJECT_FILES_FOLDER = "files";
/** A file crosses the connection in one message. */
export const PROJECT_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** Where a file copied into a project lands. */
export function projectFilePath(workspaceRoot: string, name: string): string {
  return getCloneDestinationPath(
    getCloneDestinationPath(workspaceRoot, PROJECT_FILES_FOLDER),
    name,
  );
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(file.name));
    reader.onload = () => {
      const url = String(reader.result);
      resolve(url.slice(url.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Copies files from this device into a project's own folder. */
export function useCopyProjectFiles() {
  const gt = useGT();
  const m = useMessages();
  const writeFile = useAtomCommand(projectEnvironment.writeFile, { reportFailure: false });
  return async (
    environmentId: EnvironmentId,
    workspaceRoot: string,
    files: ReadonlyArray<File>,
  ) => {
    for (const file of files) {
      const fail = (error: unknown) =>
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add ${{ file: file.name }}`,
            description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
          }),
        );
      const contents = await readBase64(file).catch((error: unknown) => {
        fail(error);
        return null;
      });
      if (contents === null) continue;
      const result = await writeFile({
        environmentId,
        input: {
          cwd: workspaceRoot,
          relativePath: `${PROJECT_FILES_FOLDER}/${file.name}`,
          contents,
          encoding: "base64",
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        fail(squashAtomCommandFailure(result));
      }
    }
  };
}
