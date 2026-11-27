import { createPublicLinkObservation, createPublicObservationSender, type PublicLinkObservation } from './observation.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicLinkApi, type PublicLinkApi } from './api.js';
import { createPublicLinkConfigStore, defaultPublicLinkRuntimePath, replacePublicLinkFile, storedPublicLinkCompatibilityPath, writePublicLinkFile, type PublicLinkConfigStore } from './config.js';
import { createPublicCodexRuntime, type PublicCodexRuntime } from './codex.js';
import { defaultPublicLinkKbIndexPath, syncKnowledgeBaseIndex } from './kbIndex.js';
import { startPublicKbMcpHttpServer, type PublicKbMcpHandle } from './kbMcp.js';
import { startPublicLinkLocalUiServer, type PublicLinkLocalUiHandle } from './localUi.js';
import { buildProtocolRuntimeIdentity, readPublicSourceRuntimeIdentity, verifyPublicSourcePackage } from './packageIdentity.js';
import { validatePublicLinkWorkspace } from './workspace.js';
import { assertNoPendingUpdate } from './updateState.js';
import {
  objectValue,
  type PublicLinkCodexConfig,
  type PublicLinkConfig,
  type PublicLinkDigest,
  type PublicLinkFailureReason,
  type PublicLinkRuntimeIdentity,
  type PublicLinkRuntimeHealth,
  type PublicLinkRuntimeTask
} from './protocol.js';

export interface PublicLinkRuntimeStatus {
  readonly state: 'stopped' | 'starting' | 'running' | 'busy' | 'failed';
  readonly pid: number;
  readonly sequence: number;
  readonly currentTask?: string;
  readonly lastError?: string;
  readonly localUiUrl?: string;
  readonly updatedAt: string;
}

export interface PublicLinkRuntime {
  runOnce(signal?: AbortSignal): Promise<'no-task' | 'completed' | 'failed'>;
  serve(signal?: AbortSignal): Promise<void>;
  status(): PublicLinkRuntimeStatus;
  stop(): Promise<void>;
}

export function createPublicLinkRuntime(input: {
  readonly config?: PublicLinkConfigStore;
  readonly api?: PublicLinkApi;
  readonly codex?: PublicCodexRuntime;
  readonly runtimePath?: string;
  readonly pollMs?: number;
  readonly leaseMs?: number;
  readonly turnTimeoutMs?: number;
  readonly identity?: PublicLinkRuntimeIdentity;
  readonly validateWorkspace?: typeof validatePublicLinkWorkspace;
  readonly maintenanceMs?: number;
  readonly completionRetryDelayMs?: number;
  readonly localUiPort?: number;
  readonly publishStatus?: (value: PublicLinkRuntimeStatus) => Promise<void>;
} = {}): PublicLinkRuntime {
  const configStore = input.config ?? createPublicLinkConfigStore();
  const shutdown = new AbortController();
  const api = input.api ?? createPublicLinkApi(fetch, { signal: shutdown.signal });
  const telemetry = createPublicObservationSender(async (sequence, observation) => {
    const config = await configStore.load();
    if (config) await api.uploadObservation?.(config.serverUrl, config.credential, sequence, observation);
  });
  let kbMcp: PublicKbMcpHandle | undefined;
  let kbMcpConfigKey: string | undefined;
  let localUi: PublicLinkLocalUiHandle | undefined;
  let currentCodexConfig: PublicLinkCodexConfig | undefined;
  let activeCodexConfigKey: string | undefined;
  const codex = input.codex ?? createPublicCodexRuntime({
    kbMcpUrl: () => kbMcp?.endpoint,
    codexConfig: () => currentCodexConfig
  });
  const runtimePath = path.resolve(input.runtimePath ?? defaultPublicLinkRuntimePath());
  const pollMs = bounded(input.pollMs ?? 2_000, 250, 60_000);
  const leaseMs = bounded(input.leaseMs ?? 120_000, 30_000, 600_000);
  const turnTimeoutMs = bounded(input.turnTimeoutMs ?? 15 * 60_000, 30_000, 60 * 60_000);
  const maintenanceMs = bounded(input.maintenanceMs ?? Math.min(30_000, Math.floor(leaseMs / 3)), 1, Math.floor(leaseMs / 3));
  const completionRetryDelayMs = bounded(input.completionRetryDelayMs ?? 500, 0, 10_000);
  const validateWorkspace = input.validateWorkspace ?? validatePublicLinkWorkspace;
  let state: PublicLinkRuntimeStatus['state'] = 'stopped';
  let sequence = 0;
  let currentTask: string | undefined;
  let lastError: string | undefined;
  let stopped = false;
  let sequenceLoaded = false;
  let recoveryTask: string | undefined;
  let pendingPublish: Promise<void> = Promise.resolve();
  let pendingHeartbeat: Promise<void> = Promise.resolve();
  let pendingCodexReload: Promise<void> = Promise.resolve();
  let owning = false;

  const withOwnership = async <T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    signal?.throwIfAborted();
    if (owning) throw new Error('This Link configuration already has an active runtime');
    owning = true;
    const lockPath = `${configStore.filePath}.runtime.lock`;
    const owner = JSON.stringify({ pid: process.pid, token: randomUUID() });
    let acquired = false;
    const stop = () => shutdown.abort(new Error('Link runtime stopped'));
    try {
      await assertNoPendingUpdate(configStore.filePath);
      await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
      await writePublicLinkFile(lockPath, owner, true).catch(() => { throw new Error('Link runtime lock exists; inspect the owning process before recovering a stale lock'); });
      acquired = true;
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
      shutdown.signal.throwIfAborted();
      return await action();
    } finally {
      signal?.removeEventListener('abort', stop);
      try {
        if (acquired && await readFile(lockPath, 'utf8').catch(() => '') === owner) await rm(lockPath, { force: true });
      } finally { owning = false; }
    }
  };

  const loadSequence = async (): Promise<void> => {
    if (sequenceLoaded) return;
    sequenceLoaded = true;
    const previous = await readPublicLinkRuntimeStatus(runtimePath);
    if (previous) {
      sequence = previous.sequence;
      recoveryTask = previous.currentTask;
      currentTask = recoveryTask;
    }
  };

  const runtimeHealth = (config?: PublicLinkConfig): PublicLinkRuntimeHealth => {
    const root = process.env.CEKAI_LINK_SOURCE_PACKAGE_ROOT;
    let artifactIntegrity: PublicLinkRuntimeHealth['artifactIntegrity'] = 'unverified';
    if (root) {
      try {
        const artifact = verifyPublicSourcePackage(root);
        artifactIntegrity = artifact.packageArtifactId === input.identity?.publicPackageArtifactId ? 'verified' : 'invalid';
      } catch { artifactIntegrity = 'invalid'; }
    }
    const kbConfig = config?.knowledgeBase;
    const kbIndex = kbMcp?.currentIndex();
    const knowledgeBase: PublicLinkRuntimeHealth['knowledgeBase'] = kbConfig
      ? kbIndex
        ? {
            configured: true,
            name: kbConfig.name,
            status: 'ready',
            docCount: kbIndex.stats.docCount,
            activeDocCount: kbIndex.stats.activeDocCount,
            chunkCount: kbIndex.stats.chunkCount,
            indexRevision: kbIndex.indexRevision,
            lastIndexedAt: kbIndex.indexedAt,
            lastSyncDurationMs: kbIndex.durationMs
          }
        : { configured: true, name: kbConfig.name, status: 'unavailable' }
      : undefined;
    return {
      artifactIntegrity,
      agentRuntime: {
        total: currentTask ? 1 : 0, active: currentTask && !recoveryTask ? 1 : 0,
        recoveryRequired: recoveryTask ? 1 : 0, resumable: 0
      },
      ...(knowledgeBase ? { knowledgeBase } : {})
    };
  };

  const publish = (): Promise<void> => {
    const value: PublicLinkRuntimeStatus = {
      state,
      pid: process.pid,
      sequence,
      ...(currentTask ? { currentTask } : {}),
      ...(lastError ? { lastError } : {}),
      ...(localUi ? { localUiUrl: localUi.url } : {}),
      updatedAt: new Date().toISOString()
    };
    // Lifecycle callbacks can arrive in the same pipe chunk. Preserve snapshot
    // order and allow only one replacement at a time (Windows rename semantics).
    const publication = pendingPublish.then(async () => {
      if (input.publishStatus) { await input.publishStatus(value); return; }
      await mkdir(path.dirname(runtimePath), { recursive: true, mode: 0o700 });
      const temporary = `${runtimePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
      try { await replacePublicLinkFile(temporary, runtimePath); } catch (error) { await rm(temporary, { force: true }); throw error; }
    });
    // A failed write still rejects its caller, without poisoning later recovery.
    pendingPublish = publication.catch(() => undefined);
    return publication;
  };

  const loadConfig = async (): Promise<PublicLinkConfig> => {
    const config = await configStore.load();
    if (!config) throw new Error('Cekai Link is not paired; run setup first');
    if (!config.workspace) throw new Error('Cekai Link has no registered workspace; run setup first');
    currentCodexConfig = config.codex;
    return config;
  };

  const applyCodexConfigIfChanged = (
    nextCodex: PublicLinkCodexConfig | undefined,
    options: { readonly restartImmediately?: boolean } = {}
  ): Promise<{ readonly appliedImmediately: boolean; readonly restartError?: string }> => {
    const reload = pendingCodexReload.then(async () => {
      currentCodexConfig = nextCodex;
      const nextKey = JSON.stringify(nextCodex ?? {});
      const health = codex.health();
      if (health.activeTurn || state === 'busy') {
        return { appliedImmediately: false };
      }
      if (activeCodexConfigKey === undefined && !options.restartImmediately) {
        activeCodexConfigKey = nextKey;
        return { appliedImmediately: true };
      }
      if (activeCodexConfigKey === nextKey && (!options.restartImmediately || health.state === 'ready')) {
        return { appliedImmediately: true };
      }
      activeCodexConfigKey = nextKey;
      await codex.close().catch(() => undefined);
      if (options.restartImmediately) {
        try {
          await codex.start();
          if (lastError && state !== 'failed') {
            lastError = undefined;
            await publish().catch(() => undefined);
          }
        } catch (error) {
          const restartError = error instanceof Error ? error.message : 'Codex 重启失败';
          lastError = restartError;
          await publish().catch(() => undefined);
          return { appliedImmediately: false, restartError };
        }
      }
      return { appliedImmediately: true };
    });
    pendingCodexReload = reload.then(() => undefined, () => undefined);
    return reload;
  };

  const closeLocalUi = async (): Promise<void> => {
    const current = localUi;
    localUi = undefined;
    if (current) await current.close();
  };

  const closeKbMcp = async (): Promise<void> => {
    const current = kbMcp;
    kbMcp = undefined;
    kbMcpConfigKey = undefined;
    if (current) await current.close();
  };

  const ensureKbMcp = async (config: PublicLinkConfig): Promise<PublicKbMcpHandle | undefined> => {
    const kb = config.knowledgeBase;
    if (!kb) {
      await closeKbMcp();
      return undefined;
    }
    const key = `${kb.rootIdentity}:${kb.name}:${kb.projectScope ?? ''}:${config.workspace?.canonicalRoot ?? ''}`;
    if (kbMcp && kbMcpConfigKey === key) return kbMcp;
    await closeKbMcp();
    try {
      kbMcp = await startPublicKbMcpHttpServer({
        config: kb,
        indexPath: defaultPublicLinkKbIndexPath(configStore.filePath),
        defaultWorkspaceRoot: config.workspace?.canonicalRoot
      });
      kbMcpConfigKey = key;
      return kbMcp;
    } catch {
      kbMcp = undefined;
      kbMcpConfigKey = undefined;
      return undefined;
    }
  };

  const heartbeat = (config: PublicLinkConfig): Promise<void> => {
    const beat = pendingHeartbeat.then(async () => {
      await loadSequence();
      const health = runtimeHealth(config);
      if (health.artifactIntegrity === 'invalid') throw new Error('Public Link package integrity is invalid');
      if (!Number.isSafeInteger(sequence + 1)) throw new Error('Link heartbeat sequence is exhausted');
      sequence += 1;
      await api.heartbeat(config.serverUrl, config.credential, { sequence, ...(currentTask ? { currentTaskId: currentTask } : {}), ...(input.identity ? { identity: input.identity } : {}), runtimeHealth: health });
    });
    pendingHeartbeat = beat.catch(() => undefined);
    return beat;
  };

  const processPendingControlCommand = async (config: PublicLinkConfig): Promise<void> => {
    if (!api.claimControlCommand || !api.completeControlCommand) return;
    let command;
    try {
      command = await api.claimControlCommand(config.serverUrl, config.credential);
    } catch {
      // Older Central deployments without /api/worker/control/* remain fully compatible.
      return;
    }
    if (!command) return;
    if (command.type === 'kb_sync') {
      if (!config.knowledgeBase) {
        await api.completeControlCommand(config.serverUrl, config.credential, {
          commandId: command.commandId,
          outcome: 'failed',
          errorCode: 'kb-unconfigured'
        }).catch(() => undefined);
        return;
      }
      try {
        const result = kbMcp
          ? await kbMcp.sync(command.payload.mode)
          : await syncKnowledgeBaseIndex({
              config: config.knowledgeBase,
              indexPath: defaultPublicLinkKbIndexPath(configStore.filePath),
              mode: command.payload.mode
            });
        await api.completeControlCommand(config.serverUrl, config.credential, {
          commandId: command.commandId,
          outcome: 'succeeded',
          summary: {
            docCount: result.index.stats.docCount,
            activeDocCount: result.index.stats.activeDocCount,
            chunkCount: result.index.stats.chunkCount,
            added: result.added,
            updated: result.updated,
            removed: result.removed,
            unchanged: result.unchanged,
            durationMs: result.durationMs,
            indexedAt: result.index.indexedAt
          }
        }).catch(() => undefined);
        await heartbeat(config).catch(() => undefined);
      } catch {
        await api.completeControlCommand(config.serverUrl, config.credential, {
          commandId: command.commandId,
          outcome: 'failed',
          errorCode: 'kb-sync-failed'
        }).catch(() => undefined);
      }
    }
  };

  const runOnce = async (signal?: AbortSignal): Promise<'no-task' | 'completed' | 'failed'> => {
    const config = await loadConfig();
    const workspace = config.workspace;
    if (!workspace) throw new Error('Cekai Link has no registered workspace; run setup first');
    signal?.throwIfAborted();
    await loadSequence();
    // Registration is refreshed on each poll; it is not a new process startup.
    if (state !== 'running') state = 'starting';
    lastError = undefined; await publish();
    const health = runtimeHealth(config);
    if (health.artifactIntegrity === 'invalid') throw new Error('Public Link package integrity is invalid');
    const registered = await api.register(config.serverUrl, config.credential, input.identity, config.deviceName, workspace.projectId, health);
    sequence = Math.max(sequence, registered.heartbeatSequence ?? 0);
    await heartbeat(config);
    await publish();
    if (recoveryTask) throw new Error('Link runtime recovery required; inspect the previous task before restarting');
    await assertNoPendingUpdate(configStore.filePath);
    const latestConfig = (await configStore.load().catch(() => undefined)) ?? config;
    await applyCodexConfigIfChanged(latestConfig.codex, { restartImmediately: false });
    state = 'running'; await publish();
    await processPendingControlCommand(latestConfig);
    const task = await api.claim(config.serverUrl, config.credential, leaseMs);
    if (!task) { await heartbeat(config); return 'no-task'; }
    currentTask = task.taskId; state = 'busy';
    const observation = createPublicLinkObservation(Date.now(), task.queueMs);
    let outcome: PublicLinkObservation['outcome'] = 'failed', completion: PublicLinkObservation['completion'] = 'rejected';
    let category: PublicLinkObservation['failureCategory'] = 'runner-failed';
    const taskController = new AbortController();
    const cancel = () => taskController.abort(shutdown.signal.reason);
    shutdown.signal.addEventListener('abort', cancel, { once: true });
    if (shutdown.signal.aborted) cancel();
    let renewal: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    let maintenance: Promise<void> = Promise.resolve();
    let maintaining = true;
    const leaseLost = () => taskController.abort(new Error('Link task lease lost'));
    const armExpiry = (expiresAt: number) => {
      if (expiry) clearTimeout(expiry);
      expiry = setTimeout(leaseLost, Math.max(0, expiresAt - Date.now()));
    };
    const schedule = () => {
      renewal = setTimeout(() => {
        maintenance = (async () => {
          taskController.signal.throwIfAborted();
          const renewalStartedAt = Date.now();
          await api.renew(config.serverUrl, config.credential, task.taskId, leaseMs);
          taskController.signal.throwIfAborted();
          // A delayed acknowledgment must not extend our local deadline beyond
          // the server's request-time lease extension.
          armExpiry(renewalStartedAt + leaseMs);
          await heartbeat(config);
          await publish();
        })().catch(leaseLost).finally(() => { if (maintaining && !taskController.signal.aborted) schedule(); });
      }, maintenanceMs);
    };
    const stopMaintenance = async () => {
      maintaining = false;
      if (renewal) clearTimeout(renewal);
      await maintenance;
      if (expiry) clearTimeout(expiry);
    };
    let startedKbForTask = false;
    try {
      await publish();
      await heartbeat(config);
      assertTarget(config, task);
      const observed = await validateWorkspace(workspace.canonicalRoot, workspace.os);
      if (observed.canonicalRoot !== workspace.canonicalRoot || observed.workspaceId !== workspace.workspaceId
        || observed.rootIdentity !== workspace.rootIdentity || observed.workspaceKind !== workspace.workspaceKind) throw new Error('Registered workspace identity has changed; run setup with an explicitly registered workspace');
      if (task.leaseExpiresAt <= Date.now()) throw new Error('Link task lease lost');
      armExpiry(task.leaseExpiresAt); schedule();
      let activeKb = kbMcp;
      if (!activeKb && config.knowledgeBase) {
        activeKb = await ensureKbMcp(config);
        startedKbForTask = Boolean(activeKb);
      }
      if (activeKb) await activeKb.ensureFresh().catch(() => undefined);
      const kbContext = activeKb?.projectHint(workspace.canonicalRoot);
      observation.start();
      const answer = await codex.runTurn({
        workspaceKey: workspace.workspaceId, bindingRef: task.bindingRef, cwd: workspace.canonicalRoot,
        request: new TextDecoder('utf-8', { fatal: true }).decode(task.requestBytes), timeoutMs: turnTimeoutMs, signal: taskController.signal,
        ...(kbContext ? { kbContext } : {}),
        onLifecycle: async stage => { observation.lifecycle(stage); await publish(); }
      });
      observation.end();
      await stopMaintenance();
      taskController.signal.throwIfAborted();
      const answerBytes = Uint8Array.from(Buffer.from(answer, 'utf8'));
      category = 'completion-failed';
      await retryTransientCentralCall(
        () => api.complete(config.serverUrl, config.credential, task, answerBytes),
        { maxAttempts: 3, baseDelayMs: completionRetryDelayMs, signal: shutdown.signal }
      );
      outcome = 'succeeded'; completion = 'accepted';
      state = 'running';
      return 'completed';
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'public Link task failed';
      const reason = failureReason(error);
      observation.end();
      if (reason === 'lease-lost') category = 'lease-lost';
      if (reason === 'codex-maximum-duration-timeout') { category = 'codex-maximum-duration-timeout'; outcome = 'timed-out'; }
      await retryTransientCentralCall(
        () => api.fail(config.serverUrl, config.credential, task, reason),
        { maxAttempts: 3, baseDelayMs: completionRetryDelayMs, signal: shutdown.signal }
      ).then(() => { completion = 'accepted'; }, () => { recoveryTask = task.taskId; });
      state = 'failed'; await publish();
      return 'failed';
    } finally {
      telemetry.emit(observation.summarize(outcome, completion, category));
      await stopMaintenance();
      if (startedKbForTask) await closeKbMcp();
      shutdown.signal.removeEventListener('abort', cancel);
      currentTask = recoveryTask;
      await heartbeat(config).catch(() => undefined);
      await publish().catch(() => undefined);
    }
  };

  return {
    async runOnce(signal) { return withOwnership(() => runOnce(shutdown.signal), signal); },
    async serve(signal) {
      return withOwnership(async () => {
        await loadSequence();
        stopped = false; state = 'starting'; await publish();
        try {
          const config = await loadConfig();
          activeCodexConfigKey = JSON.stringify(config.codex ?? {});
          await ensureKbMcp(config);
          localUi = await startPublicLinkLocalUiServer({
            configStore,
            runtimePath,
            port: input.localUiPort,
            getRuntimeStatus: () => ({
              state,
              pid: process.pid,
              sequence,
              ...(currentTask ? { currentTask } : {}),
              ...(lastError ? { lastError } : {}),
              ...(localUi ? { localUiUrl: localUi.url } : {}),
              updatedAt: new Date().toISOString()
            }),
            getCodexHealth: () => codex.health(),
            getRecoveryTask: () => recoveryTask,
            clearRecoveryTask: async () => {
              if (codex.health().activeTurn || state === 'busy') return { cleared: false, busy: true };
              const had = Boolean(recoveryTask || lastError);
              recoveryTask = undefined;
              currentTask = undefined;
              lastError = undefined;
              if (state === 'failed') state = 'running';
              await publish().catch(() => undefined);
              const latest = await configStore.load().catch(() => undefined);
              if (latest) await heartbeat(latest).catch(() => undefined);
              return { cleared: had };
            },
            getKbMcp: () => kbMcp,
            onCodexConfigUpdated: (nextCodex) => applyCodexConfigIfChanged(nextCodex, { restartImmediately: true }),
            onKbSynced: async (latestConfig) => { await heartbeat(latestConfig); }
          }).catch(() => undefined);
          await publish();
          await codex.start();
          while (!shutdown.signal.aborted && !stopped) {
            const outcome = await runOnce(shutdown.signal).catch(async (error) => {
              lastError = error instanceof Error ? error.message : 'public Link loop failed'; state = 'failed'; await publish(); return 'failed' as const;
            });
            if (outcome === 'no-task' || outcome === 'failed') {
              try { await delay(pollMs, shutdown.signal); }
              catch (error) { if (!shutdown.signal.aborted) throw error; }
            }
          }
        } catch (error) {
          lastError = error instanceof Error ? error.message : 'public Link startup failed';
          throw error;
        } finally {
          await closeLocalUi();
          state = 'stopped'; currentTask = recoveryTask;
          try { await publish(); } finally { await codex.close(); await closeKbMcp(); }
        }
      }, signal);
    },
    status() { return { state, pid: process.pid, sequence, ...(currentTask ? { currentTask } : {}), ...(lastError ? { lastError } : {}), ...(localUi ? { localUiUrl: localUi.url } : {}), updatedAt: new Date().toISOString() }; },
    async stop() { if (owning) { stopped = true; shutdown.abort(new Error('Link runtime stopped')); } await closeLocalUi(); await codex.close(); await closeKbMcp(); }
  };
}

export async function readPublicLinkRuntimeStatus(filePath = defaultPublicLinkRuntimePath()): Promise<PublicLinkRuntimeStatus | undefined> {
  try {
    const value = objectValue(JSON.parse(await readFile(filePath, 'utf8')), 'runtime status');
    const state = value.state;
    if (!['stopped', 'starting', 'running', 'busy', 'failed'].includes(String(state))) throw new Error();
    if (!Number.isSafeInteger(value.pid) || Number(value.pid) <= 0 || !Number.isSafeInteger(value.sequence) || Number(value.sequence) < 0) throw new Error();
    if (typeof value.updatedAt !== 'string') throw new Error();
    return {
      state: state as PublicLinkRuntimeStatus['state'], pid: Number(value.pid), sequence: Number(value.sequence),
      ...(typeof value.currentTask === 'string' ? { currentTask: value.currentTask } : {}),
      ...(typeof value.lastError === 'string' ? { lastError: value.lastError } : {}),
      ...(typeof value.localUiUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value.localUiUrl) ? { localUiUrl: value.localUiUrl } : {}),
      updatedAt: value.updatedAt
    };
  } catch (error) {
    if (isCode(error, 'ENOENT')) return undefined;
    throw new Error('Public Link runtime status is invalid');
  }
}

export function readPublicLinkRuntimeIdentity(artifactRoot = process.env.CEKAI_LINK_ARTIFACT_ROOT, mappingPath?: string): PublicLinkRuntimeIdentity | undefined {
  const sourceRoot = process.env.CEKAI_LINK_SOURCE_PACKAGE_ROOT;
  if (sourceRoot) {
    const explicitMapping = mappingPath !== undefined ? mappingPath : process.env.CEKAI_LINK_COMPATIBILITY_PATH?.trim();
    if (explicitMapping) return readPublicSourceRuntimeIdentity(sourceRoot, explicitMapping);
    const storedMapping = storedPublicLinkCompatibilityPath();
    if (storedMapping) {
      try { return readPublicSourceRuntimeIdentity(sourceRoot, storedMapping); }
      catch { return buildProtocolRuntimeIdentity(verifyPublicSourcePackage(sourceRoot)); }
    }
    return buildProtocolRuntimeIdentity(verifyPublicSourcePackage(sourceRoot));
  }
  if (!artifactRoot) return undefined;
  try {
    const manifest = JSON.parse(readFileSync(`${artifactRoot}/artifact-manifest.json`, 'utf8')) as Record<string, unknown>;
    const releaseId = digest(manifest.releaseId);
    const contractDigest = digest(manifest.contractDigest);
    const roleDigest = digest(manifest.sourceLinkRoleDigest);
    const sourceRevision = typeof manifest.revision === 'string' ? manifest.revision : undefined;
    const protocolVersion = Number(manifest.protocolVersion);
    const artifactId = digest(manifest.artifactId);
    if (!sourceRevision || !Number.isInteger(protocolVersion) || !releaseId || !contractDigest || !roleDigest || !artifactId) return undefined;
    const release = objectValue(JSON.parse(readFileSync(path.join(artifactRoot, 'dist/release-manifest.json'), 'utf8')), 'legacy compatibility');
    const link = objectValue(objectValue(release.artifacts, 'legacy artifacts').link, 'legacy link');
    const components = objectValue(link.components, 'legacy components');
    const mcp = digest(components.mcp); const schemas = digest(components.schemas); const skills = digest(components.skills);
    if (release.releaseId !== releaseId || release.sourceRevision !== sourceRevision || link.digest !== roleDigest || !mcp || !schemas || !skills) return undefined;
    return { role: 'link', publicPackageArtifactId: artifactId, releaseId, sourceRevision, protocolVersion, contractDigest, roleDigest,
      componentDigests: { mcp, schemas, skills } };
  } catch { return undefined; }
}

function assertTarget(config: PublicLinkConfig, task: PublicLinkRuntimeTask): void {
  const workspace = config.workspace;
  if (!workspace || task.target.workerId !== config.workerId || task.target.deviceId !== config.deviceId
    || task.target.projectId !== workspace.projectId || task.target.replicaId !== workspace.replicaId
    || task.target.workspaceId !== workspace.workspaceId || task.target.rootIdentity !== workspace.rootIdentity) {
    throw new Error('Central task target does not match this registered Link workspace');
  }
}

function failureReason(error: unknown): PublicLinkFailureReason {
  const message = error instanceof Error ? error.message : '';
  if (/lease lost/i.test(message)) return 'lease-lost';
  if (/idle/i.test(message)) return 'codex-idle-timeout';
  if (/maximum duration/i.test(message)) return 'codex-maximum-duration-timeout';
  if (/completion/i.test(message)) return 'completion-failed';
  return 'runner-failed';
}

function isTransientCentralError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : '';
  if (/canceled|aborted/i.test(message)) return false;
  return /timed out|unreachable|invalid JSON|failed \(5\d\d\)|failed \(429\)|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(message);
}

async function retryTransientCentralCall<T>(
  action: () => Promise<T>,
  options: { readonly maxAttempts: number; readonly baseDelayMs: number; readonly signal?: AbortSignal }
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt += 1;
    try {
      return await action();
    } catch (error) {
      if (attempt >= options.maxAttempts || options.signal?.aborted || !isTransientCentralError(error)) {
        throw error;
      }
      if (options.baseDelayMs > 0) {
        await delay(options.baseDelayMs * attempt, options.signal);
      }
    }
  }
}

function digest(value: unknown): PublicLinkDigest | undefined { return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value) ? value as PublicLinkDigest : undefined; }
function bounded(value: number, minimum: number, maximum: number): number { return Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, Math.floor(value))) : minimum; }
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('public Link stopped')); return; }
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      action();
    };
    const onAbort = () => finish(() => reject(signal?.reason ?? new Error('public Link stopped')));
    const timer = setTimeout(() => finish(resolve), ms);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
function isCode(error: unknown, code: string): boolean { return typeof error === 'object' && error !== null && 'code' in error && error.code === code; }
