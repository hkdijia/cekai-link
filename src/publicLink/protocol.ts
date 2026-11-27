import { createHash } from 'node:crypto';
import path from 'node:path';

export const PUBLIC_LINK_PROTOCOL_VERSION = 1 as const;
export const PUBLIC_LINK_PROFILE = 'prod-readonly' as const;

export type PublicLinkOs = 'windows' | 'macos' | 'linux';
export type PublicLinkWorkspaceKind = 'git-root' | 'collection' | 'folder';
export type PublicLinkProfile = typeof PUBLIC_LINK_PROFILE;
export type PublicLinkDigest = `sha256:${string}`;

export interface PublicLinkWorkspace {
  readonly replicaId: string;
  readonly projectId: string;
  readonly workspaceId: string;
  readonly rootIdentity: PublicLinkDigest;
  readonly rootDigest: string;
  readonly canonicalRoot: string;
  readonly os: PublicLinkOs;
  readonly workspaceKind: PublicLinkWorkspaceKind;
}

export interface PublicLinkKnowledgeBaseConfig {
  readonly kind: 'obsidian-vault';
  readonly name: string;
  /** Local vault path only; never sent to Central. */
  readonly canonicalRoot: string;
  readonly rootIdentity: PublicLinkDigest;
  readonly autoSyncOnAsk: boolean;
  readonly projectScope?: string;
}

export type PublicLinkCodexReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'inherit';
export type PublicLinkCodexConnectionMode = 'inherit' | 'custom';

export interface PublicLinkCodexCustomProvider {
  readonly mode: PublicLinkCodexConnectionMode;
  /** OpenAI Responses-compatible base URL (HTTPS; HTTP allowed only for loopback). */
  readonly baseUrl?: string;
  /** Local-only API key; never sent to Central and never echoed back by local UI / CLI. */
  readonly apiKey?: string;
  readonly wireApi?: 'responses';
}

export interface PublicLinkCodexConfig {
  readonly model?: string;
  readonly reasoningEffort?: PublicLinkCodexReasoningEffort;
  readonly isolateMcpServers?: boolean;
  readonly provider?: PublicLinkCodexCustomProvider;
}

export interface PublicLinkConfig {
  readonly version: 1;
  readonly serverUrl: string;
  readonly credential: string;
  readonly workerId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  /** Local file reference only; never sent to Central. */
  readonly compatibilityPath?: string;
  readonly workspace?: PublicLinkWorkspace;
  /** Optional local read-only Obsidian knowledge base; never synced to Central. */
  readonly knowledgeBase?: PublicLinkKnowledgeBaseConfig;
  /** Optional local Codex execution tuning; never sent to Central. */
  readonly codex?: PublicLinkCodexConfig;
}

export interface PublicLinkRuntimeIdentity {
  readonly role: 'link';
  readonly publicPackageArtifactId?: PublicLinkDigest;
  readonly packageVersion?: string;
  readonly releaseId: PublicLinkDigest;
  readonly sourceRevision: string;
  readonly protocolVersion: number;
  readonly contractDigest: PublicLinkDigest;
  readonly roleDigest: PublicLinkDigest;
  /** Opaque compatibility fields, not bundled tools or capabilities. */
  readonly componentDigests: { readonly mcp: PublicLinkDigest; readonly schemas: PublicLinkDigest; readonly skills: PublicLinkDigest };
}

export interface PublicLinkKnowledgeBaseHealth {
  readonly configured: boolean;
  readonly name?: string;
  readonly status: 'ready' | 'unindexed' | 'unavailable' | 'unconfigured';
  readonly docCount?: number;
  readonly activeDocCount?: number;
  readonly chunkCount?: number;
  readonly indexRevision?: string;
  readonly lastIndexedAt?: string;
  readonly lastSyncDurationMs?: number;
  readonly lastErrorCode?: 'vault-missing' | 'vault-unreadable' | 'index-write-failed' | 'unknown';
}

export interface PublicLinkControlCommand {
  readonly commandId: string;
  readonly type: 'kb_sync';
  readonly payload: { readonly mode: 'incremental' | 'full' };
}

export interface PublicLinkControlCommandCompletion {
  readonly commandId: string;
  readonly outcome: 'succeeded' | 'failed';
  readonly summary?: {
    readonly docCount: number;
    readonly activeDocCount: number;
    readonly chunkCount: number;
    readonly added: number;
    readonly updated: number;
    readonly removed: number;
    readonly unchanged: number;
    readonly durationMs: number;
    readonly indexedAt: string;
  };
  readonly errorCode?: string;
}

/** Existing Central health contract, without message bodies or workspace paths. */
export interface PublicLinkRuntimeHealth {
  readonly artifactIntegrity: 'verified' | 'unverified' | 'invalid';
  readonly agentRuntime: {
    readonly total: number;
    readonly active: number;
    readonly recoveryRequired: number;
    readonly resumable: number;
  };
  readonly knowledgeBase?: PublicLinkKnowledgeBaseHealth;
}

export interface PublicLinkCentralSnapshot {
  readonly schemaVersion: 1;
  readonly conversationBinding: 'active' | 'required';
  readonly activeBindingCount: number;
  readonly registeredProjectCount: number;
  readonly centralCompatibility: 'accepted' | 'compatible' | 'staged' | 'incompatible' | 'missing' | 'unconfigured' | 'unknown';
  readonly dispatchReady: boolean | null;
}

export interface PublicLinkRuntimeTask {
  readonly taskId: string;
  readonly executionId: string;
  readonly operationId?: string;
  readonly bindingRef: string;
  readonly environmentProfile: PublicLinkProfile;
  readonly requestDigest: PublicLinkDigest;
  readonly requestBytes: Uint8Array;
  readonly target: {
    readonly deviceId: string;
    readonly workerId: string;
    readonly projectId: string;
    readonly replicaId: string;
    readonly workspaceId: string;
    readonly rootIdentity: PublicLinkDigest;
  };
  readonly leaseExpiresAt: number;
  readonly queueMs?: number;
}

export type PublicLinkFailureReason =
  | 'runner-failed'
  | 'completion-failed'
  | 'lease-lost'
  | 'codex-idle-timeout'
  | 'codex-post-output-completion-timeout'
  | 'codex-maximum-duration-timeout';

export function parsePublicLinkConfig(value: unknown): PublicLinkConfig {
  const record = objectValue(value, 'Link configuration');
  assertKeys(record, ['version', 'serverUrl', 'credential', 'workerId', 'deviceId', 'deviceName', 'workspace', 'compatibilityPath', 'knowledgeBase', 'codex'], 'Link configuration');
  if (record.version !== 1) throw new Error('Link configuration version is unsupported');
  const base: PublicLinkConfig = {
    version: 1 as const,
    serverUrl: httpsServerUrl(stringValue(record.serverUrl, 'serverUrl')),
    credential: stringValue(record.credential, 'credential'),
    workerId: stringValue(record.workerId, 'workerId'),
    deviceId: stringValue(record.deviceId, 'deviceId'),
    deviceName: stringValue(record.deviceName, 'deviceName'),
    ...(record.compatibilityPath === undefined ? {} : { compatibilityPath: absoluteLocalPath(record.compatibilityPath, 'compatibilityPath') }),
    ...(record.workspace === undefined ? {} : { workspace: parseWorkspace(record.workspace) }),
    ...(record.knowledgeBase === undefined ? {} : { knowledgeBase: parseKnowledgeBase(record.knowledgeBase) }),
    ...(record.codex === undefined ? {} : { codex: parseCodexConfig(record.codex) })
  };
  return base;
}

const VALID_CODEX_REASONING_EFFORTS = new Set<PublicLinkCodexReasoningEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'inherit']);

export function customProviderBaseUrl(value: string): { readonly url: string; readonly loopback: boolean } {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || /[?#]/.test(value)) {
    throw new Error('codex.provider.baseUrl is invalid');
  }
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('codex.provider.baseUrl is invalid'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('codex.provider.baseUrl must use HTTPS; HTTP is allowed only for loopback testing');
  }
  return { url: url.toString().replace(/\/+$/, ''), loopback };
}

export function parseCodexConfig(value: unknown): PublicLinkCodexConfig {
  const record = objectValue(value, 'codex');
  assertKeys(record, ['model', 'reasoningEffort', 'isolateMcpServers', 'provider'], 'codex');
  let model: string | undefined;
  if (record.model !== undefined) {
    const raw = stringValue(record.model, 'codex.model');
    if (raw.length > 120 || !/^[A-Za-z0-9._:/-]+$/.test(raw)) throw new Error('codex.model is invalid');
    model = raw;
  }
  let reasoningEffort: PublicLinkCodexReasoningEffort | undefined;
  if (record.reasoningEffort !== undefined) {
    const raw = stringValue(record.reasoningEffort, 'codex.reasoningEffort') as PublicLinkCodexReasoningEffort;
    if (!VALID_CODEX_REASONING_EFFORTS.has(raw)) throw new Error('codex.reasoningEffort is invalid');
    reasoningEffort = raw;
  }
  if (record.isolateMcpServers !== undefined && typeof record.isolateMcpServers !== 'boolean') {
    throw new Error('codex.isolateMcpServers is invalid');
  }
  let provider: PublicLinkCodexCustomProvider | undefined;
  if (record.provider !== undefined) {
    const p = objectValue(record.provider, 'codex.provider');
    assertKeys(p, ['mode', 'baseUrl', 'apiKey', 'wireApi'], 'codex.provider');
    const mode = p.mode;
    if (mode !== 'inherit' && mode !== 'custom') throw new Error('codex.provider.mode is invalid');
    let parsedBaseUrl: { readonly url: string; readonly loopback: boolean } | undefined;
    if (p.baseUrl !== undefined) {
      parsedBaseUrl = customProviderBaseUrl(stringValue(p.baseUrl, 'codex.provider.baseUrl'));
    }
    let apiKey: string | undefined;
    if (p.apiKey !== undefined) {
      const rawKey = stringValue(p.apiKey, 'codex.provider.apiKey');
      if (rawKey.length > 4096 || /[\r\n\0]/.test(rawKey)) throw new Error('codex.provider.apiKey is invalid');
      apiKey = rawKey;
    }
    let wireApi: 'responses' | undefined;
    if (p.wireApi !== undefined) {
      if (p.wireApi !== 'responses') throw new Error('codex.provider.wireApi is invalid');
      wireApi = 'responses';
    }
    if (mode === 'custom') {
      if (!parsedBaseUrl) throw new Error('独立自定义连接必须填写 Base URL');
      if (!model || model.toLowerCase() === 'inherit') throw new Error('独立自定义连接必须填写模型名');
      if (!parsedBaseUrl.loopback && !apiKey) throw new Error('独立自定义连接必须填写 API Key');
    }
    provider = {
      mode,
      ...(parsedBaseUrl ? { baseUrl: parsedBaseUrl.url } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(wireApi !== undefined ? { wireApi } : {})
    };
  }
  return {
    ...(model !== undefined ? { model } : {}),
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    ...(record.isolateMcpServers !== undefined ? { isolateMcpServers: record.isolateMcpServers } : {}),
    ...(provider !== undefined ? { provider } : {})
  };
}

function absoluteLocalPath(value: unknown, label: string): string {
  const result = stringValue(value, label);
  if (!path.isAbsolute(result)) throw new Error(`${label} is invalid`);
  return result;
}

export function parseKnowledgeBase(value: unknown): PublicLinkKnowledgeBaseConfig {
  const record = objectValue(value, 'knowledgeBase');
  assertKeys(record, ['kind', 'name', 'canonicalRoot', 'rootIdentity', 'autoSyncOnAsk', 'projectScope'], 'knowledgeBase');
  if (record.kind !== 'obsidian-vault') throw new Error('knowledgeBase.kind is invalid');
  if (typeof record.autoSyncOnAsk !== 'boolean') throw new Error('knowledgeBase.autoSyncOnAsk is invalid');
  return {
    kind: 'obsidian-vault',
    name: stringValue(record.name, 'knowledgeBase.name'),
    canonicalRoot: absoluteLocalPath(record.canonicalRoot, 'knowledgeBase.canonicalRoot'),
    rootIdentity: digestValue(record.rootIdentity, 'knowledgeBase.rootIdentity'),
    autoSyncOnAsk: record.autoSyncOnAsk,
    ...(record.projectScope === undefined ? {} : { projectScope: stringValue(record.projectScope, 'knowledgeBase.projectScope') })
  };
}

export function parseWorkspace(value: unknown): PublicLinkWorkspace {
  const record = objectValue(value, 'workspace');
  assertKeys(record, ['replicaId', 'projectId', 'workspaceId', 'rootIdentity', 'rootDigest', 'canonicalRoot', 'os', 'workspaceKind'], 'workspace');
  const os = record.os;
  const workspaceKind = record.workspaceKind;
  if (os !== 'windows' && os !== 'macos' && os !== 'linux') throw new Error('workspace.os is invalid');
  if (workspaceKind !== 'git-root' && workspaceKind !== 'collection' && workspaceKind !== 'folder') throw new Error('workspace kind is invalid');
  return {
    replicaId: stringValue(record.replicaId, 'replicaId'),
    projectId: stringValue(record.projectId, 'projectId'),
    workspaceId: stringValue(record.workspaceId, 'workspaceId'),
    rootIdentity: digestValue(record.rootIdentity, 'rootIdentity'),
    rootDigest: stringValue(record.rootDigest, 'rootDigest'),
    canonicalRoot: stringValue(record.canonicalRoot, 'canonicalRoot'),
    os,
    workspaceKind
  };
}

export function parseCentralSnapshot(value: unknown): PublicLinkCentralSnapshot {
  const root = objectValue(value, 'Central snapshot');
  if (root.ok !== true) throw new Error('Central snapshot response is not successful');
  const snapshot = objectValue(root.snapshot, 'Central snapshot');
  if (snapshot.schemaVersion !== 1) throw new Error('Central snapshot schema is unsupported');
  if (snapshot.conversationBinding !== 'active' && snapshot.conversationBinding !== 'required') throw new Error('Central binding state is invalid');
  if (!Number.isInteger(snapshot.activeBindingCount) || Number(snapshot.activeBindingCount) < 0) throw new Error('Central binding count is invalid');
  if (!Number.isInteger(snapshot.registeredProjectCount) || Number(snapshot.registeredProjectCount) < 0) throw new Error('Central project count is invalid');
  const compatibility = snapshot.centralCompatibility;
  const allowed = ['accepted', 'compatible', 'staged', 'incompatible', 'missing', 'unconfigured', 'unknown'] as const;
  if (!allowed.includes(compatibility as typeof allowed[number])) throw new Error('Central compatibility is invalid');
  if (snapshot.dispatchReady !== null && typeof snapshot.dispatchReady !== 'boolean') throw new Error('Central dispatch state is invalid');
  return {
    schemaVersion: 1,
    conversationBinding: snapshot.conversationBinding,
    activeBindingCount: Number(snapshot.activeBindingCount),
    registeredProjectCount: Number(snapshot.registeredProjectCount),
    centralCompatibility: compatibility as PublicLinkCentralSnapshot['centralCompatibility'],
    dispatchReady: snapshot.dispatchReady as boolean | null
  };
}

export function digestBytes(value: Uint8Array): PublicLinkDigest {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

export function encodeBytes(value: Uint8Array): string { return Buffer.from(value).toString('base64'); }

export function decodeBytes(value: unknown, label: string): Uint8Array {
  if (typeof value !== 'string' || !value) throw new Error(`${label} is missing`);
  try {
    const bytes = Uint8Array.from(Buffer.from(value, 'base64'));
    if (Buffer.from(bytes).toString('base64') !== value) throw new Error();
    return bytes;
  } catch { throw new Error(`${label} is invalid`); }
}

export function digestValue(value: unknown, label: string): PublicLinkDigest {
  const result = stringValue(value, label);
  if (!/^sha256:[a-f0-9]{64}$/.test(result)) throw new Error(`${label} is invalid`);
  return result as PublicLinkDigest;
}

export function stringValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) throw new Error(`${label} is invalid`);
  return value;
}

export function objectValue(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} is invalid`);
  return value as Record<string, unknown>;
}

export function httpsServerUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Central URL is invalid'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('Central URL must use HTTPS; HTTP is allowed only for loopback testing');
  }
  return value.replace(/\/$/, '');
}

export function assertIdentifier(value: unknown, label: string): string {
  const result = stringValue(value, label);
  if (result.length > 256 || /[\\/\r\n\t]/.test(result)) throw new Error(`${label} is invalid`);
  return result;
}

function assertKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  if (Object.keys(record).some((key) => !allowedSet.has(key))) throw new Error(`${label} contains unsupported fields`);
}
