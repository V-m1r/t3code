import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProjectMoveRecord } from "@t3tools/contracts/projectMove";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as DeviceService from "../../device/DeviceService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectHomeReactor from "../../orchestration-v2/ProjectHomeReactor.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestrationEventStore from "../../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectCopies from "../../project/ProjectCopies.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, linkTo, servePeer, type ServedPeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ProjectMove from "./ProjectMove.ts";
import * as ProjectMoveStore from "./ProjectMoveStore.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

// Two whole machines, each with its own database, orchestrator, links, served tools and clones of
// the same repositories. Either can lose its server and start it again on the same data.

export const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

export const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ProjectMove.testkit",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

const codexProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

export interface MachineOptions {
  readonly id: string;
  readonly label: string;
  readonly root: string;
  readonly provider?: Partial<ServerProvider> | null;
  readonly freeBytes?: number;
  readonly timing?: Partial<Context.Service.Shape<typeof ProjectMove.ProjectMoveTiming>>;
  /** Runs around each call to the other machine, to lose or refuse one. */
  readonly onCall?: (
    tool: string,
    call: Effect.Effect<unknown, OrchestratorMcpFailure>,
    input: unknown,
  ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
}

/** One boot of a machine's server on the data in `root`. */
const bootMachine = (options: MachineOptions, held: Ref.Ref<ReadonlySet<string>>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const descriptor = descriptorOf(options.id, options.label, { projectMoves: true });
    const state = path.join(options.root, "state");
    const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), state).pipe(
      Layer.provide(NodeServices.layer),
    );
    const layerDatabase = SqlitePersistence.layerFromPath(path.join(state, "test.sqlite")).pipe(
      Layer.provide(NodeServices.layer),
    );
    const layerStores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provideMerge(layerDatabase),
      Layer.provide(layerNode),
    );
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      {
        name: options.id,
        runtimePolicyOverride: {
          cwd: options.root,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        },
      },
      ProviderAdapterRegistry.layerSingle(
        makeCapturingCodexAdapter(captured, {
          response: `${options.label} replied.`,
          modelSelection,
          holdTurnFor: (text) =>
            Ref.get(held).pipe(
              Effect.map((texts) => [...texts].some((entry) => text.includes(entry))),
              Effect.repeat({ while: (holds) => holds, schedule: Schedule.spaced("20 millis") }),
              Effect.asVoid,
            ),
        }),
      ),
      // Turns a stopped server left running are settled as the real one settles them.
      { databaseLayer: layerDatabase, recoverOnStartup: true },
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
      Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
      Layer.provideMerge(layerStores),
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(Layer.provideMerge(layerConfig), Layer.provide(layerNode)),
      ),
      Layer.provide(layerNode),
    );
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerPeers = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      // Both machines are served on 127.0.0.1, so only `localhost` stands for one's own.
      Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
      Layer.provide(FetchHttpClient.layer),
    );
    const { onCall } = options;
    const layerForwarding =
      onCall === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.map(PeerForwarding.PeerForwarding, (peer) =>
              PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  onCall(tool.name, peer.call(scope, tool, environmentId, input), input) as never,
              }),
            ),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const layerProvider = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) =>
        ProviderRegistry.ProviderRegistry.of({
          ...registry,
          getProviders: Effect.succeed(
            options.provider === null ? [] : [codexProvider(options.provider)],
          ),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const layerMoves = ProjectMove.layer.pipe(
      Layer.provideMerge(ThreadHandoff.layer),
      Layer.provideMerge(ProjectCopies.layer),
      Layer.provideMerge(Layer.mergeAll(HandoffGit.layer, ProjectMoveStore.layer)),
      Layer.provideMerge(layerForwarding),
      Layer.provideMerge(layerProvider),
      Layer.provideMerge(
        Layer.effect(DeviceService.DeviceService, DeviceService.makeWithHosts(new Map())),
      ),
      Layer.provide(
        Layer.succeed(ProjectMove.ProjectMoveTiming, {
          giveUpAfter: Duration.minutes(5),
          retryEvery: Duration.millis(50),
          cloneAskEvery: Duration.millis(50),
          cloneLimit: Duration.minutes(1),
          idleCheckEvery: Duration.millis(20),
          mainThreadGrace: Duration.millis(200),
          ...options.timing,
        }),
      ),
      Layer.provide(
        Layer.succeed(ProjectCopies.FreeBytes, () =>
          Effect.succeed(options.freeBytes ?? 100 * 1024 ** 3),
        ),
      ),
    );
    const base = yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
      Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provideMerge(layerPeers),
      Layer.provideMerge(layerEnvironment),
      Layer.provideMerge(layerThreads),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(layerNode),
      Layer.fresh,
      Layer.build,
    );
    // Built on top, so these stand in for the plain ones the toolkit support brings.
    const own = yield* layerMoves.pipe(
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(base)),
      Layer.fresh,
      Layer.build,
    );
    // The served tools bring their own, which knows what was uploaded through them.
    const context = Context.omit(HandoffImport.HandoffImport)(Context.merge(base, own));
    const services = {
      descriptor,
      context,
      captured,
      links: Context.get(context, PeerLinks.PeerLinks),
      orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
      threads: Context.get(context, ThreadManagement.ThreadManagementService),
      projects: Context.get(context, ProjectService.ProjectService),
      copies: Context.get(context, ProjectCopies.ProjectCopies),
      handoff: Context.get(context, ThreadHandoff.ThreadHandoff),
      moves: Context.get(context, ProjectMove.ProjectMove),
      store: Context.get(context, ProjectMoveStore.ProjectMoveStore),
      launch: Context.get(context, ThreadLaunch.ThreadLaunchService),
    };
    yield* services.handoff.start_();
    yield* services.moves.start_();
    yield* ProjectHomeReactor.ProjectHomeReactor.pipe(
      Effect.flatMap((reactor) => reactor.start()),
      Effect.provide(
        ProjectHomeReactor.layer.pipe(Layer.provide(OrchestrationEventStore.layer), Layer.fresh),
      ),
      Effect.provideContext(context),
    );
    return services;
  });

export type Booted = Effect.Success<ReturnType<typeof bootMachine>>;

export interface Machine {
  readonly label: string;
  readonly root: string;
  /** A turn whose text holds one of these stays open until it is stopped or let go. */
  readonly held: Ref.Ref<ReadonlySet<string>>;
  /** Its server as it runs now. */
  readonly now: () => Booted;
  readonly served: ServedPeer;
  /** Ends its server where it stands, as a crash or a closed laptop does. */
  readonly stop: Effect.Effect<void>;
  readonly start: Effect.Effect<void>;
}

/**
 * A machine whose tools the other one reaches at one address for the whole test. While its server
 * is stopped that address does not answer.
 */
export const makeMachine = Effect.fnUntraced(function* (options: MachineOptions) {
  const held = yield* Ref.make<ReadonlySet<string>>(new Set());
  const host = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  let scope = yield* Scope.make();
  let current: Booted | undefined;
  const boot = Effect.gen(function* () {
    scope = yield* Scope.make();
    current = yield* bootMachine(options, held).pipe(
      Effect.provideContext(host),
      Scope.provide(scope),
      Effect.orDie,
    );
  });
  yield* boot;
  yield* Effect.addFinalizer((exit) => Scope.close(scope, exit));
  const served = yield* serveMachine(() => current);
  return {
    label: options.label,
    root: options.root,
    held,
    now: () => {
      if (current === undefined) throw new Error(`${options.label} is stopped`);
      return current;
    },
    served,
    stop: Effect.suspend(() => {
      current = undefined;
      return Scope.close(scope, Exit.void);
    }),
    start: boot,
  } satisfies Machine;
});

const serveMachine = (current: () => Booted | undefined) =>
  Effect.gen(function* () {
    const booted = current();
    if (booted === undefined) return yield* Effect.die("the machine is not running");
    // Uploads are stored and read with the served peer's own configuration.
    const services = Context.omit(
      ServerConfig.ServerConfig,
      ServerSecretStore.ServerSecretStore,
    )(booted.context);
    const layerServices = Layer.succeedContext(services);
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerThreadToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      // Built with the attachment tools, since both keep one list of who uploaded what.
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(layerServices))),
      Layer.provide(layerServices),
    );
    // An address of its own: the machines are not one server with two names.
    const address = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    return yield* servePeer(
      booted.descriptor,
      tools,
      ServerHttp.layerAttachmentUploadRoute.pipe(Layer.provide(layerServices)),
    ).pipe(Effect.provideContext(Context.merge(services, address)));
  });

/** Links both ways with full access, as the card's button does. */
export const linkBoth = (left: Machine, right: Machine) =>
  Effect.gen(function* () {
    yield* linkTo(left.now().links, right.served, "full-access");
    yield* linkTo(right.now().links, left.served, "full-access");
  });

/** The projection of a thread once `done` holds, read after each of its events. */
export const until = (
  machine: Machine,
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) => {
  const { orchestrator } = machine.now();
  return orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );
};

const isOver = (progress: ProjectMoveRecord | undefined) =>
  progress !== undefined && !["preparing", "moving"].includes(progress.state);

/** How the move ended, as its card on the machine it left shows it. */
export const moveEnded = (
  machine: Machine,
  threadId: ThreadId,
  moveId: string,
  state?: ProjectMoveRecord["state"],
) =>
  until(machine, threadId, ({ turnItems }) =>
    turnItems.some(
      (item) =>
        item.type === "handoff_request" &&
        item.move?.progress?.moveId === moveId &&
        isOver(item.move.progress) &&
        (state === undefined || item.move.progress.state === state),
    ),
  ).pipe(
    Effect.map(({ turnItems }) => {
      const item = turnItems.find(
        (entry) => entry.type === "handoff_request" && entry.move?.progress?.moveId === moveId,
      );
      if (item?.type !== "handoff_request" || item.move?.progress === undefined)
        throw new Error("no card");
      return item.move.progress;
    }),
  );

export const send = (machine: Machine, threadId: ThreadId, key: string, text: string) =>
  machine.now().orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:send:${key}`),
    threadId,
    messageId: MessageId.make(`message:${key}`),
    text,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
  });
