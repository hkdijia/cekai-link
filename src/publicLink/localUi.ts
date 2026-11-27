import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { readLocalCodexConfigSummary, testCustomCodexProviderConnection, type PublicCodexRuntime } from './codex.js';
import type { PublicLinkConfigStore } from './config.js';
import { readPublicLinkSnapshot } from './inspect.js';
import {
  defaultPublicLinkKbIndexPath,
  resolveKnowledgeBaseProjectScope,
  searchKnowledgeBase,
  syncKnowledgeBaseIndex
} from './kbIndex.js';
import type { PublicKbMcpHandle } from './kbMcp.js';
import { renderPublicLinkLocalUiHtml } from './localUiTemplate.js';
import { verifyPublicSourcePackage } from './packageIdentity.js';
import { customProviderBaseUrl, parseCodexConfig, type PublicLinkCodexConfig, type PublicLinkConfig } from './protocol.js';
import type { PublicLinkRuntimeStatus } from './runtime.js';

export const DEFAULT_LOCAL_UI_PORT = 4318;
const MAX_PORT_FALLBACK_OFFSET = 10;
const MAX_BODY_BYTES = 32 * 1024;
const SNAPSHOT_CACHE_TTL_MS = 10_000;
const ALLOWED_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;

export interface PublicLinkLocalUiHandle {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

export interface StartPublicLinkLocalUiOptions {
  readonly configStore: PublicLinkConfigStore;
  readonly runtimePath: string;
  readonly getRuntimeStatus: () => PublicLinkRuntimeStatus;
  readonly getCodexHealth?: () => ReturnType<PublicCodexRuntime['health']>;
  readonly getRecoveryTask: () => string | undefined;
  readonly clearRecoveryTask: () => Promise<{ readonly cleared: boolean; readonly busy?: boolean }>;
  readonly getKbMcp: () => PublicKbMcpHandle | undefined;
  readonly onCodexConfigUpdated: (codex: PublicLinkCodexConfig) => Promise<{
    readonly appliedImmediately: boolean;
    readonly restartError?: string;
  }>;
  readonly onKbSynced?: (config: PublicLinkConfig) => Promise<void>;
  readonly readSnapshot?: typeof readPublicLinkSnapshot;
  readonly snapshotCacheTtlMs?: number;
  readonly testProviderConnection?: typeof testCustomCodexProviderConnection;
  readonly codexConfigPath?: string;
  /** Port override: 0 disables the UI; undefined tries DEFAULT_LOCAL_UI_PORT..+10. */
  readonly port?: number;
  /** When true (used in tests), bind ephemeral port 0 on 127.0.0.1 instead of disabling. */
  readonly ephemeralPort?: boolean;
}

export function resolveLocalUiPortConfig(explicit?: number): { readonly disabled: boolean; readonly ports: readonly number[] } {
  if (explicit !== undefined) {
    if (explicit === 0) return { disabled: true, ports: [] };
    return { disabled: false, ports: [explicit] };
  }
  const raw = process.env.CEKAI_LINK_UI_PORT?.trim();
  if (raw !== undefined && raw !== '') {
    if (raw === '0' || raw.toLowerCase() === 'false' || raw.toLowerCase() === 'off') {
      return { disabled: true, ports: [] };
    }
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
      return { disabled: false, ports: [parsed] };
    }
  }
  return {
    disabled: false,
    ports: Array.from({ length: MAX_PORT_FALLBACK_OFFSET + 1 }, (_, offset) => DEFAULT_LOCAL_UI_PORT + offset)
  };
}

export async function startPublicLinkLocalUiServer(
  options: StartPublicLinkLocalUiOptions
): Promise<PublicLinkLocalUiHandle | undefined> {
  const token = randomBytes(16).toString('hex');
  const html = renderPublicLinkLocalUiHtml(token);
  const tokenBuffer = Buffer.from(token, 'utf8');
  const rawReadSnapshot = options.readSnapshot ?? readPublicLinkSnapshot;
  const snapshotCacheTtlMs = options.snapshotCacheTtlMs ?? SNAPSHOT_CACHE_TTL_MS;
  let cachedSnapshot: {
    readonly value: Awaited<ReturnType<typeof readPublicLinkSnapshot>>;
    readonly expiresAt: number;
  } | undefined;
  let snapshotInFlight: {
    readonly gen: number;
    readonly promise: ReturnType<typeof readPublicLinkSnapshot>;
  } | undefined;
  let snapshotGen = 0;

  const invalidateSnapshotCache = () => {
    snapshotGen += 1;
    cachedSnapshot = undefined;
    snapshotInFlight = undefined;
  };

  const readSnapshot: typeof readPublicLinkSnapshot = async (snapOpts) => {
    const now = Date.now();
    if (cachedSnapshot && now < cachedSnapshot.expiresAt) {
      return cachedSnapshot.value;
    }
    if (snapshotInFlight && snapshotInFlight.gen === snapshotGen) {
      return snapshotInFlight.promise;
    }
    const gen = snapshotGen;
    const promise = rawReadSnapshot(snapOpts).then((value) => {
      if (snapshotGen === gen && snapshotCacheTtlMs > 0) {
        cachedSnapshot = { value, expiresAt: Date.now() + snapshotCacheTtlMs };
      }
      return value;
    }).finally(() => {
      if (snapshotInFlight?.gen === gen) snapshotInFlight = undefined;
    });
    snapshotInFlight = { gen, promise };
    return promise;
  };

  let boundPort = 0;
  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      options,
      html,
      tokenBuffer,
      getPort: () => boundPort,
      readSnapshot,
      invalidateSnapshotCache
    });
  });

  const candidatePorts = options.ephemeralPort ? [0] : resolveLocalUiPortConfig(options.port).ports;
  if (candidatePorts.length === 0) return undefined;

  let listening = false;
  for (const candidate of candidatePorts) {
    const ok = await tryListenLoopback(server, candidate);
    if (ok) {
      listening = true;
      break;
    }
  }
  if (!listening) return undefined;

  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    return undefined;
  }
  boundPort = address.port;
  const url = `http://127.0.0.1:${boundPort}`;
  return {
    url,
    port: boundPort,
    token,
    close: () => closeServer(server)
  };
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: {
    readonly options: StartPublicLinkLocalUiOptions;
    readonly html: string;
    readonly tokenBuffer: Buffer;
    readonly getPort: () => number;
    readonly readSnapshot: typeof readPublicLinkSnapshot;
    readonly invalidateSnapshotCache: () => void;
  }
): Promise<void> {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  const host = req.headers.host ?? '';
  if (!ALLOWED_HOST_PATTERN.test(host)) {
    return sendJson(res, 403, { error: 'Forbidden host header' });
  }

  const method = (req.method ?? 'GET').toUpperCase();
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

  if (method === 'GET' && pathname === '/') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'"
    );
    res.end(ctx.html);
    return;
  }

  if (method === 'GET' && pathname === '/api/local/state') {
    if (!verifyLocalStateGetSecurity(req, ctx.getPort(), ctx.tokenBuffer)) {
      return sendJson(res, 403, { error: 'Forbidden cross-site or missing local token' });
    }
    try {
      const config = await ctx.options.configStore.load();
      const snapshot = await ctx.readSnapshot({
        configPath: ctx.options.configStore.filePath,
        runtimePath: ctx.options.runtimePath
      });
      let packageVersion: string | undefined;
      const sourceRoot = process.env.CEKAI_LINK_SOURCE_PACKAGE_ROOT;
      if (sourceRoot) {
        try { packageVersion = verifyPublicSourcePackage(sourceRoot).packageVersion; } catch { /* ignore */ }
      }
      const runtime = ctx.options.getRuntimeStatus();
      const codexHealth = ctx.options.getCodexHealth?.() ?? null;
      return sendJson(res, 200, {
        ok: true,
        localUiUrl: `http://127.0.0.1:${ctx.getPort()}`,
        ...(packageVersion ? { packageVersion } : {}),
        runtime,
        codexHealth,
        snapshot,
        workspacePath: config?.workspace?.canonicalRoot ?? null,
        recoveryTask: ctx.options.getRecoveryTask() ?? null,
        codex: publicCodexView(config?.codex),
        codexDefaults: readLocalCodexConfigSummary(ctx.options.codexConfigPath),
        knowledgeBase: {
          ...snapshot.knowledgeBase,
          canonicalRoot: config?.knowledgeBase?.canonicalRoot ?? null,
          projectScope: config?.knowledgeBase?.projectScope ?? null
        }
      });
    } catch {
      return sendJson(res, 500, { error: 'Failed to read local Link state' });
    }
  }

  if (method !== 'POST') {
    return sendJson(res, 404, { error: 'Not found' });
  }

  if (!verifyLocalPostSecurity(req, ctx.getPort(), ctx.tokenBuffer)) {
    return sendJson(res, 403, { error: 'Forbidden cross-origin or missing local token' });
  }

  let body: Record<string, unknown>;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Invalid JSON body' });
  }

  ctx.invalidateSnapshotCache();

  if (pathname === '/api/local/codex-config') {
    try {
      const current = await ctx.options.configStore.load();
      if (!current) return sendJson(res, 400, { error: 'Cekai Link 尚未完成配对配置' });
      const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
      let providerInput: Record<string, unknown> | undefined;
      if (body.provider !== undefined) {
        if (!body.provider || typeof body.provider !== 'object' || Array.isArray(body.provider)) {
          return sendJson(res, 400, { error: 'codex.provider is invalid' });
        }
        const p = body.provider as Record<string, unknown>;
        const mode = p.mode === 'custom' ? 'custom' : p.mode === 'inherit' ? 'inherit' : undefined;
        if (!mode) return sendJson(res, 400, { error: 'codex.provider.mode is invalid' });
        const savedBaseUrl = normalizeBaseUrlForMatch(current.codex?.provider?.baseUrl);
        let baseUrl: string | undefined;
        if (mode === 'inherit') {
          if (typeof p.baseUrl === 'string') {
            const trimmed = p.baseUrl.trim();
            baseUrl = trimmed ? (normalizeBaseUrlForMatch(trimmed) ?? savedBaseUrl) : undefined;
          } else {
            baseUrl = savedBaseUrl;
          }
        } else {
          baseUrl = typeof p.baseUrl === 'string'
            ? (p.baseUrl.trim() || undefined)
            : current.codex?.provider?.baseUrl;
        }
        const incomingNormalizedBaseUrl = normalizeBaseUrlForMatch(baseUrl);
        const clearApiKey = p.clearApiKey === true;
        const providedKey = typeof p.apiKey === 'string' ? p.apiKey.trim() : '';
        const canReuseSavedKey = Boolean(
          incomingNormalizedBaseUrl && savedBaseUrl && incomingNormalizedBaseUrl === savedBaseUrl
        );
        const apiKey = clearApiKey
          ? undefined
          : (providedKey || (canReuseSavedKey ? current.codex?.provider?.apiKey : undefined));
        if (mode === 'custom' || baseUrl || apiKey) {
          providerInput = {
            mode,
            ...(baseUrl ? { baseUrl } : {}),
            ...(apiKey ? { apiKey } : {}),
            wireApi: p.wireApi ?? 'responses'
          };
        }
      } else if (current.codex?.provider) {
        providerInput = { ...current.codex.provider };
      }
      const parsed = parseCodexConfig({
        ...(rawModel && rawModel.toLowerCase() !== 'inherit' ? { model: rawModel } : {}),
        ...(body.reasoningEffort !== undefined ? { reasoningEffort: body.reasoningEffort } : {}),
        ...(body.isolateMcpServers !== undefined ? { isolateMcpServers: body.isolateMcpServers } : {}),
        ...(providerInput ? { provider: providerInput } : {})
      });
      await ctx.options.configStore.save({ ...current, codex: parsed });
      const applied = await ctx.options.onCodexConfigUpdated(parsed);
      ctx.invalidateSnapshotCache();
      return sendJson(res, 200, {
        ok: true,
        codex: publicCodexView(parsed),
        appliedImmediately: applied.appliedImmediately,
        ...(applied.restartError ? { restartError: applied.restartError } : {})
      });
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : 'Codex 配置无效' });
    }
  }

  if (pathname === '/api/local/codex-test') {
    try {
      const current = await ctx.options.configStore.load();
      const rawBaseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
      const incomingNormalizedBaseUrl = normalizeBaseUrlForMatch(rawBaseUrl);
      const savedBaseUrl = normalizeBaseUrlForMatch(current?.codex?.provider?.baseUrl);
      const model = typeof body.model === 'string' ? body.model.trim() : '';
      const clearApiKey = body.clearApiKey === true;
      const providedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const canReuseSavedKey = Boolean(
        incomingNormalizedBaseUrl && savedBaseUrl && incomingNormalizedBaseUrl === savedBaseUrl
      );
      const apiKey = clearApiKey
        ? undefined
        : (providedKey || (canReuseSavedKey ? current?.codex?.provider?.apiKey : undefined));
      const testFn = ctx.options.testProviderConnection ?? testCustomCodexProviderConnection;
      const result = await testFn({
        baseUrl: incomingNormalizedBaseUrl ?? rawBaseUrl,
        model,
        ...(apiKey ? { apiKey } : {})
      });
      ctx.invalidateSnapshotCache();
      return sendJson(res, 200, result);
    } catch (error) {
      return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : '连接测试参数无效' });
    }
  }

  if (pathname === '/api/local/kb/sync') {
    const mode = body.mode === 'full' ? 'full' : 'incremental';
    try {
      const current = await ctx.options.configStore.load();
      if (!current?.knowledgeBase) return sendJson(res, 400, { error: '尚未挂载本地知识库' });
      const kbMcp = ctx.options.getKbMcp();
      const result = kbMcp
        ? await kbMcp.sync(mode)
        : await syncKnowledgeBaseIndex({
            config: current.knowledgeBase,
            indexPath: defaultPublicLinkKbIndexPath(ctx.options.configStore.filePath),
            mode
          });
      await ctx.options.onKbSynced?.(current).catch(() => undefined);
      ctx.invalidateSnapshotCache();
      return sendJson(res, 200, {
        ok: true,
        mode: result.mode,
        docCount: result.index.stats.docCount,
        activeDocCount: result.index.stats.activeDocCount,
        chunkCount: result.index.stats.chunkCount,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        unchanged: result.unchanged,
        durationMs: result.durationMs,
        indexedAt: result.index.indexedAt
      });
    } catch (error) {
      return sendJson(res, 500, { error: error instanceof Error ? error.message : '知识库同步失败' });
    }
  }

  if (pathname === '/api/local/kb/search') {
    const query = typeof body.query === 'string' ? body.query.trim() : '';
    if (!query) return sendJson(res, 400, { error: '请输入检索关键词' });
    const limit = typeof body.limit === 'number' && Number.isInteger(body.limit)
      ? Math.min(12, Math.max(1, body.limit))
      : 6;
    try {
      const current = await ctx.options.configStore.load();
      if (!current?.knowledgeBase) return sendJson(res, 400, { error: '尚未挂载本地知识库' });
      const kbMcp = ctx.options.getKbMcp();
      const index = kbMcp
        ? await kbMcp.ensureFresh()
        : (await syncKnowledgeBaseIndex({
            config: current.knowledgeBase,
            indexPath: defaultPublicLinkKbIndexPath(ctx.options.configStore.filePath),
            mode: 'incremental'
          })).index;
      const scope = resolveKnowledgeBaseProjectScope({
        index,
        workspaceRoot: current.workspace?.canonicalRoot,
        configuredScope: current.knowledgeBase.projectScope
      }).scope;
      const hits = searchKnowledgeBase(index, {
        query,
        ...(scope ? { scope } : {}),
        limit
      });
      ctx.invalidateSnapshotCache();
      return sendJson(res, 200, { ok: true, hits });
    } catch (error) {
      return sendJson(res, 500, { error: error instanceof Error ? error.message : '知识库检索失败' });
    }
  }

  if (pathname === '/api/local/recovery/clear') {
    const result = await ctx.options.clearRecoveryTask();
    ctx.invalidateSnapshotCache();
    if (result.busy) return sendJson(res, 409, { error: '当前存在正在执行的问答任务，暂不可清除恢复锁' });
    return sendJson(res, 200, { ok: true, cleared: result.cleared });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

function normalizeBaseUrlForMatch(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    return customProviderBaseUrl(trimmed).url;
  } catch {
    return undefined;
  }
}

function publicCodexView(codex?: PublicLinkCodexConfig) {
  return {
    model: codex?.model ?? 'inherit',
    reasoningEffort: codex?.reasoningEffort ?? 'low',
    isolateMcpServers: codex?.isolateMcpServers ?? true,
    provider: {
      mode: codex?.provider?.mode ?? 'inherit',
      baseUrl: codex?.provider?.baseUrl ?? '',
      hasApiKey: Boolean(codex?.provider?.apiKey),
      wireApi: codex?.provider?.wireApi ?? 'responses'
    }
  };
}

function verifyLocalToken(req: IncomingMessage, expectedToken: Buffer): boolean {
  const provided = req.headers['x-cekai-local-token'];
  if (typeof provided !== 'string') return false;
  const actual = Buffer.from(provided, 'utf8');
  return actual.length === expectedToken.length && timingSafeEqual(actual, expectedToken);
}

function verifyLocalStateGetSecurity(req: IncomingMessage, port: number, expectedToken: Buffer): boolean {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
    if (!allowedOrigins.has(origin)) return false;
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin') return false;
  return verifyLocalToken(req, expectedToken);
}

function verifyLocalPostSecurity(req: IncomingMessage, port: number, expectedToken: Buffer): boolean {
  const origin = req.headers.origin;
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  if (!origin || !allowedOrigins.has(origin)) return false;
  const fetchSite = req.headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin') return false;
  return verifyLocalToken(req, expectedToken);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) throw new Error('Request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(`${JSON.stringify(payload)}\n`);
}

function tryListenLoopback(server: HttpServer, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => {
      server.removeListener('listening', onListening);
      resolve(false);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(true);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

function closeServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}
