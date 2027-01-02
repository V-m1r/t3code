import {
  isDelegatedAppThread,
  isListedThreadLineage,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import { readProjectPromptHistory } from "./projectPromptHistory.ts";
import * as ProjectStore from "./ProjectStore.ts";

/** What a thread's agent hears about its project: its role there and the user's instructions. */
export const makeReadProjectPolicy = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  return Effect.fn("ProjectHome.readProjectPolicy")(function* (thread: OrchestrationV2AppThread) {
    const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
    if (project === undefined) return undefined;
    const isHome = project.homeThreadId === thread.id;
    const hasHome =
      !isHome &&
      (project.homeThreadId !== null ||
        project.copies.some((copy) => copy.homeThreadId !== null)) &&
      // A delegated task answers the thread that started it.
      isListedThreadLineage(thread.lineage) &&
      !isDelegatedAppThread(thread);
    const before = yield* readProjectPromptHistory(thread).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const wasHome = !isHome && before.wasHome;
    const { instructionsChanged } = before;
    const hasInstructions = project.instructions.trim() !== "";
    if (!(isHome || hasHome || hasInstructions || wasHome || instructionsChanged)) return undefined;
    return {
      title: project.title,
      instructions: project.instructions,
      isHome,
      ...(hasHome ? { hasHome } : {}),
      ...(isHome && project.copies.length > 0 ? { copies: project.copies } : {}),
      ...(wasHome ? { wasHome } : {}),
      ...(instructionsChanged ? { instructionsChanged } : {}),
    };
  });
});
