import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import type { PublicLinkKnowledgeBaseConfig } from './protocol.js';
import {
  buildKnowledgeBaseOverview,
  getKnowledgeBaseRelated,
  readKnowledgeBaseDocument,
  resolveKnowledgeBaseProjectScope,
  searchKnowledgeBase,
  syncKnowledgeBaseIndex,
  type KnowledgeBaseIndex,
  type KnowledgeBaseSyncResult
} from './kbIndex.js';

export interface PublicKbMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly readOnlyHint: true;
    readonly destructiveHint: false;
    readonly idempotentHint: true;
    readonly openWorldHint: false;
  };
}

export interface PublicKbMcpHandle {
  readonly endpoint: string;
  sync(mode?: 'incremental' | 'full'): Promise<KnowledgeBaseSyncResult>;
  ensureFresh(maxAgeMs?: number): Promise<KnowledgeBaseIndex>;
  projectHint(workspaceRoot?: string): { readonly name: string; readonly projectScope?: string; readonly projectName?: string; readonly entryDocPath?: string };
  currentIndex(): KnowledgeBaseIndex | undefined;
  close(): Promise<void>;
}

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MAX_REQUEST_BYTES = 256 * 1024;

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

export const PUBLIC_KB_MCP_TOOLS: readonly PublicKbMcpToolDefinition[] = [
  {
    name: 'kb_overview',
    description: '获取本机 Obsidian 知识库（如 cekai-doc）全局导航、已登记项目入口、全局约定、经验清单，以及与当前工作区匹配的项目文档列表。回答业务、架构、规划或历史背景问题时优先调用。',
    inputSchema: {
      type: 'object',
      properties: {
        projectScope: { type: 'string', description: '可选项目名称或 scope（不传时返回全局及默认匹配项目概览）。' }
      },
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'kb_search',
    description: '按关键词检索本机知识库 Markdown 切片，返回带标题面包屑、status/as_of 状态提醒与相关度的 Top-K 命中。默认跳过模板和 90-原始资料/ 不可信数据。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '中文业务词、项目名、术语或英文关键词。' },
        scope: { type: 'string', description: '可选：优先加权的项目 scope 或目录名。' },
        includeRaw: { type: 'boolean', description: '是否包含 90-原始资料/（默认 false）。' },
        limit: { type: 'integer', minimum: 1, maximum: 15, description: '返回条数（默认 8，最大 15）。' }
      },
      required: ['query'],
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'kb_read',
    description: '只读读取本机知识库中指定相对路径文档的正文或指定章节，附带 Frontmatter 状态提醒与双向链接。',
    inputSchema: {
      type: 'object',
      properties: {
        docPath: { type: 'string', description: '知识库内相对路径，例如 "10-项目/策凯平台/项目入口.md"。' },
        heading: { type: 'string', description: '可选：仅读取匹配的章节标题内容。' },
        maxChars: { type: 'integer', minimum: 500, maximum: 20000, description: '最大返回字符数（默认 12000）。' }
      },
      required: ['docPath'],
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  },
  {
    name: 'kb_related',
    description: '查询指定文档的一跳 Obsidian [[双向链接]] 出链与反链邻居文档，用于顺藤摸瓜补齐关联业务规则、复盘或排障经验。',
    inputSchema: {
      type: 'object',
      properties: {
        docPath: { type: 'string', description: '知识库内相对路径。' }
      },
      required: ['docPath'],
      additionalProperties: false
    },
    annotations: READ_ONLY_TOOL_ANNOTATIONS
  }
];

export function createPublicKbMcpRuntime(input: {
  readonly config: PublicLinkKnowledgeBaseConfig;
  readonly indexPath?: string;
  readonly defaultWorkspaceRoot?: string;
}) {
  let index: KnowledgeBaseIndex | undefined;
  let lastSyncedAtMs = 0;
  let syncing: Promise<KnowledgeBaseSyncResult> | undefined;

  const sync = async (mode: 'incremental' | 'full' = 'incremental'): Promise<KnowledgeBaseSyncResult> => {
    if (syncing) return syncing;
    syncing = syncKnowledgeBaseIndex({
      config: input.config,
      indexPath: input.indexPath,
      mode,
      previous: index
    }).then((result) => {
      index = result.index;
      lastSyncedAtMs = Date.now();
      return result;
    }).finally(() => { syncing = undefined; });
    return syncing;
  };

  const ensureFresh = async (maxAgeMs = 15_000): Promise<KnowledgeBaseIndex> => {
    if (!index) {
      const result = await sync('incremental');
      return result.index;
    }
    if (input.config.autoSyncOnAsk && Date.now() - lastSyncedAtMs >= maxAgeMs) {
      const result = await sync('incremental');
      return result.index;
    }
    return index;
  };

  const resolveDefaultScope = (current: KnowledgeBaseIndex, override?: string): string | undefined => {
    if (override?.trim()) return override.trim();
    return resolveKnowledgeBaseProjectScope({
      index: current,
      workspaceRoot: input.defaultWorkspaceRoot,
      configuredScope: input.config.projectScope
    }).scope;
  };

  const handleJsonRpc = async (payload: unknown): Promise<Record<string, unknown> | undefined> => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return rpcError(null, -32600, 'Invalid JSON-RPC request');
    }
    const message = payload as Record<string, unknown>;
    const id = message.id === undefined ? undefined : (message.id as string | number | null);
    const method = typeof message.method === 'string' ? message.method : '';

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return undefined;
    }
    if (method === 'initialize') {
      const params = record(message.params);
      const clientVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.trim()
        ? params.protocolVersion.trim()
        : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        result: {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'cekai-kb', version: '1.0.0' }
        }
      };
    }
    if (method === 'ping') {
      return { jsonrpc: '2.0', id: id ?? null, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id: id ?? null, result: { tools: PUBLIC_KB_MCP_TOOLS } };
    }
    if (method === 'tools/call') {
      const params = record(message.params);
      const name = typeof params.name === 'string' ? params.name : '';
      const args = record(params.arguments);
      try {
        const current = await ensureFresh();
        const data = await invokeTool(name, args, current);
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
          }
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : 'kb tool call failed' }]
          }
        };
      }
    }
    if (id === undefined) return undefined;
    return rpcError(id, -32601, `Unsupported MCP method: ${method}`);
  };

  const invokeTool = async (name: string, args: Record<string, unknown>, current: KnowledgeBaseIndex): Promise<unknown> => {
    if (name === 'kb_overview') {
      const scope = resolveDefaultScope(current, optionalString(args.projectScope));
      return buildKnowledgeBaseOverview(current, scope);
    }
    if (name === 'kb_search') {
      const query = optionalString(args.query);
      if (!query) throw new Error('kb_search requires a non-empty query');
      const scope = resolveDefaultScope(current, optionalString(args.scope));
      const limit = typeof args.limit === 'number' && Number.isInteger(args.limit) ? args.limit : 8;
      const includeRaw = args.includeRaw === true;
      return {
        vaultName: current.vaultName,
        ...(scope ? { preferredScope: scope } : {}),
        hits: searchKnowledgeBase(current, { query, scope, includeRaw, limit })
      };
    }
    if (name === 'kb_read') {
      const docPath = optionalString(args.docPath);
      if (!docPath) throw new Error('kb_read requires docPath');
      return await readKnowledgeBaseDocument({
        vaultRoot: input.config.canonicalRoot,
        index: current,
        docPath,
        ...(optionalString(args.heading) ? { heading: optionalString(args.heading) } : {}),
        ...(typeof args.maxChars === 'number' && Number.isInteger(args.maxChars) ? { maxChars: args.maxChars } : {})
      });
    }
    if (name === 'kb_related') {
      const docPath = optionalString(args.docPath);
      if (!docPath) throw new Error('kb_related requires docPath');
      return getKnowledgeBaseRelated(current, docPath);
    }
    throw new Error(`Unknown cekai-kb tool: ${name}`);
  };

  return {
    sync,
    ensureFresh,
    handleJsonRpc,
    currentIndex: () => index,
    projectHint(workspaceRoot = input.defaultWorkspaceRoot) {
      if (!index) return { name: input.config.name, ...(input.config.projectScope ? { projectScope: input.config.projectScope } : {}) };
      const resolved = resolveKnowledgeBaseProjectScope({
        index,
        workspaceRoot,
        configuredScope: input.config.projectScope
      });
      return {
        name: input.config.name,
        ...(resolved.scope ? { projectScope: resolved.scope } : {}),
        ...(resolved.projectName ? { projectName: resolved.projectName } : {}),
        ...(resolved.entryDocPath ? { entryDocPath: resolved.entryDocPath } : {})
      };
    }
  };
}

/** Starts a local loopback Streamable-HTTP JSON-RPC MCP server bound to 127.0.0.1 with a random path token. */
export async function startPublicKbMcpHttpServer(input: {
  readonly config: PublicLinkKnowledgeBaseConfig;
  readonly indexPath?: string;
  readonly defaultWorkspaceRoot?: string;
}): Promise<PublicKbMcpHandle> {
  const runtime = createPublicKbMcpRuntime(input);
  await runtime.sync('incremental');
  const routePath = `/mcp/${randomUUID().replaceAll('-', '')}`;
  const server = createServer((request, response) => {
    void handleHttpRequest(request, response, routePath, runtime.handleJsonRpc);
  });
  await listenLoopback(server);
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('cekai-kb loopback MCP endpoint is unavailable');
  }
  return {
    endpoint: `http://127.0.0.1:${address.port}${routePath}`,
    sync: runtime.sync,
    ensureFresh: runtime.ensureFresh,
    projectHint: runtime.projectHint,
    currentIndex: runtime.currentIndex,
    close: () => closeServer(server)
  };
}

/** Runs `cekai-kb` as a standard JSON-line stdio MCP server for direct local Codex / IDE integration. */
export async function runPublicKbMcpStdioServer(input: {
  readonly config: PublicLinkKnowledgeBaseConfig;
  readonly indexPath?: string;
  readonly defaultWorkspaceRoot?: string;
}): Promise<void> {
  const runtime = createPublicKbMcpRuntime(input);
  await runtime.sync('incremental');
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let payload: unknown;
    try { payload = JSON.parse(trimmed); }
    catch {
      process.stdout.write(`${JSON.stringify(rpcError(null, -32700, 'Parse error'))}\n`);
      continue;
    }
    const response = await runtime.handleJsonRpc(payload);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  }
}

async function handleHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  expectedPath: string,
  handleJsonRpc: (payload: unknown) => Promise<Record<string, unknown> | undefined>
): Promise<void> {
  if (request.url !== expectedPath) {
    response.writeHead(404).end();
    return;
  }
  if (request.method === 'DELETE') {
    response.writeHead(204).end();
    return;
  }
  if (request.method !== 'POST') {
    response.writeHead(405).end();
    return;
  }
  let body: unknown;
  try {
    body = await readJsonBody(request);
  } catch {
    response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify(rpcError(null, -32700, 'Parse error')));
    return;
  }
  const reply = await handleJsonRpc(body);
  if (!reply) {
    response.writeHead(202).end();
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(reply));
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_REQUEST_BYTES) throw new Error('MCP request body exceeds limit');
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function listenLoopback(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
}

function closeServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function rpcError(id: string | number | null, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}
