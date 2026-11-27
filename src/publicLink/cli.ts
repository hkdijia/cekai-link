import { createPublicLinkApi } from './api.js';
import { createPublicLinkConfigStore } from './config.js';
import { readPublicLinkSnapshot } from './inspect.js';
import {
  defaultPublicLinkKbIndexPath,
  readKnowledgeBaseIndex,
  resolveKnowledgeBaseProjectScope,
  searchKnowledgeBase,
  syncKnowledgeBaseIndex,
  validatePublicLinkKnowledgeBase
} from './kbIndex.js';
import { runPublicKbMcpStdioServer } from './kbMcp.js';
import { createPublicLinkRuntime, readPublicLinkRuntimeIdentity } from './runtime.js';
import { askPublicLinkQuestion, runPublicLinkSetup } from './setup.js';
import { assertIdentifier, httpsServerUrl, type PublicLinkCodexReasoningEffort } from './protocol.js';
import { validatePublicLinkWorkspace } from './workspace.js';
import { verifyPublicSourcePackage } from './packageIdentity.js';
import { operatePublicLinkService, runPublicLinkServiceHost, type PublicLinkServiceAction } from './service.js';
import { runPublicLinkUpdate, type PublicUpdateCommand } from './update.js';
import { assertNoPendingUpdate } from './updateState.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';

export type PublicKbCommand =
  | { readonly action: 'set'; readonly directory: string; readonly name?: string; readonly projectScope?: string }
  | { readonly action: 'sync'; readonly full: boolean }
  | { readonly action: 'status' }
  | { readonly action: 'search'; readonly query: string; readonly scope?: string; readonly includeRaw: boolean; readonly limit?: number; readonly directory?: string }
  | { readonly action: 'mcp'; readonly directory?: string }
  | { readonly action: 'unset' };

export type PublicConfigCommand =
  | { readonly action: 'show' }
  | {
      readonly action: 'set';
      readonly model?: string;
      readonly reasoningEffort?: PublicLinkCodexReasoningEffort;
      readonly isolateMcpServers?: boolean;
      readonly providerMode?: 'inherit';
    };

export type PublicLinkCommand =
  | { readonly command: 'help' | 'version' }
  | { readonly command: 'inspect'; readonly json: boolean }
  | { readonly command: 'setup' }
  | { readonly command: 'pair'; readonly stdinCode: boolean; readonly serverUrl: string }
  | { readonly command: 'workspace-add'; readonly directory: string }
  | { readonly command: 'kb'; readonly kb: PublicKbCommand }
  | { readonly command: 'config'; readonly configCommand: PublicConfigCommand }
  | { readonly command: 'service'; readonly action: PublicLinkServiceAction }
  | { readonly command: 'service-install-disabled' }
  | { readonly command: 'update'; readonly update: PublicUpdateCommand }
  | { readonly command: 'service-host'; readonly configPath: string }
  | { readonly command: 'run' };

const usage = 'Usage: cekai-link setup | run | inspect [--json] | config <show|set> | kb <set|sync|status|search|unset|mcp> | service <install|start|status|stop|restart|uninstall> | --help | --version\n运行 cekai-link --help 查看全部命令和首次接入步骤。';
const help = [
  'Cekai Link — 本机工作区只读问答', '',
  '常用命令：',
  '  cekai-link setup             配对设备并登记自己选择的工作区；中断后可重新运行',
  '  cekai-link run               前台运行 Link，保持终端打开；Ctrl+C 正常停止',
  '  cekai-link inspect [--json]  查看状态和唯一下一步；status / doctor 为同一入口',
  '  cekai-link config show       查看本机 Codex 模型、连接模式、推理档位与全局 MCP 隔离配置',
  '  cekai-link config set [--model <name|inherit>] [--reasoning-effort <minimal|low|medium|high|xhigh|inherit>] [--isolate-mcp <true|false>] [--provider-mode <inherit>]',
  '  cekai-link kb set --path <dir> [--name <n>] [--scope <s>]  原地只读挂载本机 Obsidian 知识库并建立索引',
  '  cekai-link kb sync [--full]  增量或全量刷新本地知识库索引（绝不写入知识库目录）',
  '  cekai-link kb status         查看本机知识库挂载与索引统计',
  '  cekai-link kb search <query> [--scope <s>] [--raw] [--limit <n>]  本地只读检索知识库',
  '  cekai-link kb unset          取消知识库挂载并清理本地索引缓存（不改动原文档）',
  '  cekai-link kb mcp [--path <dir>]  以标准 stdio 模式提供只读 cekai-kb MCP 服务',
  '  cekai-link service install  可选：后台运行并在当前用户登录后启动；先正常停止前台 run',
  '  cekai-link service status   查看用户级服务；start / stop / restart / uninstall 用于启停、重启或移除',
  '  cekai-link update <version>  确认后升级到指定精确版本；可传可信原tar绝对路径',
  '  cekai-link update status    升级状态；resume 续接 / rollback 请求恢复保留版本',
  '  cekai-link --version         查看安装包版本和源码身份',
  '  cekai-link --help            查看此帮助（也可使用 help / -h）', '',
  '本机面板：运行期间默认监听 http://127.0.0.1:4318（仅本机回环，可通过 CEKAI_LINK_UI_PORT 自定义端口或设为 0 关闭），用于配置独立自定义模型连接、管理本地知识库与诊断运行状态。',
  '首次接入：先确认本机 Codex 可独立问答 → setup → run → 在目标聊天显式绑定设备和工作区。',
  '设备配对、工作区登记和聊天绑定分别完成；普通问题无需 /agent。', '',
  '高级入口：',
  '  cekai-link pair --server <https-url> [--code-stdin]',
  '  cekai-link workspace add --path <absolute-path>',
  '配对码使用隐藏输入或可信管道，不放入命令参数。', '',
  '帮助和版本查询无需配对，不读取个人 Link 配置或启动问答。',
  '接入指引：https://github.com/hkdijia/cekai-link#中文接入指引', ''
].join('\n');

export function parsePublicLinkArgs(argv: readonly string[]): PublicLinkCommand {
  if (argv.length === 0 || (argv.length === 1 && ['help', '--help', '-h'].includes(argv[0]!))) return { command: 'help' };
  if (argv.length === 1 && ['--version', '-v'].includes(argv[0]!)) return { command: 'version' };
  if ((argv[0] === 'inspect' || argv[0] === 'status' || argv[0] === 'doctor')
    && (argv.length === 1 || (argv.length === 2 && argv[1] === '--json'))) return { command: 'inspect', json: argv.length === 2 };
  if (argv[0] === 'setup' && argv.length === 1) return { command: 'setup' };
  if (argv[0] === 'run' && argv.length === 1) return { command: 'run' };
  if (argv[0] === 'kb') return { command: 'kb', kb: parseKbArgs(argv.slice(1)) };
  if (argv[0] === 'config') return { command: 'config', configCommand: parseConfigArgs(argv.slice(1)) };
  if (argv[0] === 'service' && argv[1] === 'install' && argv[2] === '--disabled' && argv.length === 3) return { command: 'service-install-disabled' };
  if (argv[0] === 'update' && (argv.length === 2 || argv.length === 3 && argv[2] === '--yes')) {
    const target = argv[1]!;
    if (target === 'status' && argv.length === 2) return { command: 'update', update: { action: 'status' } };
    if (target === 'resume' || target === 'rollback') return { command: 'update', update: { action: target, yes: argv.length === 3 } };
    if (target !== 'status' && (path.isAbsolute(target) || /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(target))) return { command: 'update', update: { action: 'apply', target, yes: argv.length === 3 } };
  }
  if (argv[0] === 'service' && argv.length === 2 && ['install', 'start', 'status', 'stop', 'restart', 'uninstall'].includes(argv[1]!)) return { command: 'service', action: argv[1] as PublicLinkServiceAction };
  if (argv[0] === 'service' && argv[1] === 'host' && argv[2] === '--config' && argv.length === 4 && path.isAbsolute(argv[3]!)) return { command: 'service-host', configPath: path.resolve(argv[3]!) };
  if (argv[0] === 'pair' && argv[1] === '--server' && (argv.length === 3 || (argv.length === 4 && argv[3] === '--code-stdin'))) {
    return { command: 'pair', stdinCode: argv.length === 4, serverUrl: httpsServerUrl(argv[2]) };
  }
  if (argv[0] === 'workspace' && argv[1] === 'add' && argv.length === 4 && argv[2] === '--path') return { command: 'workspace-add', directory: argv[3] };
  throw new Error(usage);
}

const VALID_REASONING_EFFORTS = new Set<PublicLinkCodexReasoningEffort>(['minimal', 'low', 'medium', 'high', 'xhigh', 'inherit']);

function parseConfigArgs(args: readonly string[]): PublicConfigCommand {
  const action = args[0];
  if (action === 'show' && args.length === 1) return { action: 'show' };
  if (action === 'set' && args.length >= 3 && (args.length - 1) % 2 === 0) {
    let model: string | undefined;
    let reasoningEffort: PublicLinkCodexReasoningEffort | undefined;
    let isolateMcpServers: boolean | undefined;
    let providerMode: 'inherit' | undefined;
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i];
      const value = args[i + 1];
      if (!value) throw new Error(usage);
      if (flag === '--model' && model === undefined && /^[A-Za-z0-9._:/-]{1,120}$/.test(value)) {
        model = value.toLowerCase() === 'inherit' ? 'inherit' : value;
      } else if (flag === '--reasoning-effort' && reasoningEffort === undefined && VALID_REASONING_EFFORTS.has(value as PublicLinkCodexReasoningEffort)) {
        reasoningEffort = value as PublicLinkCodexReasoningEffort;
      } else if (flag === '--isolate-mcp' && isolateMcpServers === undefined && (value === 'true' || value === 'false')) {
        isolateMcpServers = value === 'true';
      } else if (flag === '--provider-mode' && providerMode === undefined && value.toLowerCase() === 'inherit') {
        providerMode = 'inherit';
      } else {
        throw new Error(usage);
      }
    }
    if (model === undefined && reasoningEffort === undefined && isolateMcpServers === undefined && providerMode === undefined) throw new Error(usage);
    return {
      action: 'set',
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(isolateMcpServers !== undefined ? { isolateMcpServers } : {}),
      ...(providerMode !== undefined ? { providerMode } : {})
    };
  }
  throw new Error(usage);
}

function parseKbArgs(args: readonly string[]): PublicKbCommand {
  const action = args[0];
  if (action === 'status' && args.length === 1) return { action: 'status' };
  if (action === 'unset' && args.length === 1) return { action: 'unset' };
  if (action === 'sync') {
    if (args.length === 1) return { action: 'sync', full: false };
    if (args.length === 2 && args[1] === '--full') return { action: 'sync', full: true };
    throw new Error(usage);
  }
  if (action === 'mcp') {
    if (args.length === 1) return { action: 'mcp' };
    if (args.length === 3 && args[1] === '--path' && args[2]) return { action: 'mcp', directory: args[2] };
    throw new Error(usage);
  }
  if (action === 'set') {
    let directory: string | undefined;
    let name: string | undefined;
    let projectScope: string | undefined;
    for (let i = 1; i < args.length; i += 2) {
      const flag = args[i];
      const value = args[i + 1];
      if (!value) throw new Error(usage);
      if (flag === '--path' && directory === undefined) directory = value;
      else if (flag === '--name' && name === undefined) name = value;
      else if (flag === '--scope' && projectScope === undefined) projectScope = value;
      else throw new Error(usage);
    }
    if (!directory) throw new Error(usage);
    return { action: 'set', directory, ...(name ? { name } : {}), ...(projectScope ? { projectScope } : {}) };
  }
  if (action === 'search') {
    const query = args[1];
    if (!query || query.startsWith('--')) throw new Error(usage);
    let scope: string | undefined;
    let includeRaw = false;
    let limit: number | undefined;
    let directory: string | undefined;
    for (let i = 2; i < args.length; i += 1) {
      const flag = args[i];
      if (flag === '--raw' && !includeRaw) { includeRaw = true; continue; }
      const value = args[i + 1];
      if (!value) throw new Error(usage);
      if (flag === '--scope' && scope === undefined) { scope = value; i += 1; }
      else if (flag === '--path' && directory === undefined) { directory = value; i += 1; }
      else if (flag === '--limit' && limit === undefined && /^\d+$/.test(value)) { limit = Number(value); i += 1; }
      else throw new Error(usage);
    }
    return { action: 'search', query, includeRaw, ...(scope ? { scope } : {}), ...(limit !== undefined ? { limit } : {}), ...(directory ? { directory } : {}) };
  }
  throw new Error(usage);
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const command = parsePublicLinkArgs(argv);
  if (command.command === 'help') {
    process.stdout.write(help);
    return;
  }
  if (command.command === 'version') {
    const root = process.env.CEKAI_LINK_SOURCE_PACKAGE_ROOT;
    if (!root) throw new Error('安装包版本身份不可用；请从已安装的 cekai-link 入口运行 --version。');
    const identity = verifyPublicSourcePackage(root);
    process.stdout.write(`Cekai Link ${identity.packageVersion}\nsource ${identity.publicSourceRevision}\n`);
    return;
  }
  if (command.command === 'service-host') {
    try { await runPublicLinkServiceHost(command.configPath); }
    catch { process.exitCode = 1; } // Diagnose through inspect; never send raw failures to native journals.
    return;
  }
  if (command.command === 'update') {
    process.stdout.write(`${JSON.stringify(await runPublicLinkUpdate(command.update))}\n`);
    return;
  }
  if (command.command === 'service-install-disabled') {
    process.stdout.write(`${JSON.stringify(await operatePublicLinkService('install', { enableOnInstall: false }))}\n`);
    return;
  }
  if (command.command === 'service') {
    const result = await operatePublicLinkService(command.action);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const config = createPublicLinkConfigStore();
  if (command.command === 'inspect') {
    const snapshot = await readPublicLinkSnapshot({ configPath: config.filePath });
    process.stdout.write(command.json ? `${JSON.stringify(snapshot)}\n` : formatSnapshot(snapshot));
    return;
  }
  if (command.command === 'setup') {
    await runPublicLinkSetup({ config, resolveIdentity: (mappingPath) => readPublicLinkRuntimeIdentity(undefined, mappingPath),
      ask: askPublicLinkQuestion, output: (value) => process.stdout.write(`${value}\n`) });
    return;
  }
  if (command.command === 'kb') {
    await runKbCommand(command.kb, config);
    return;
  }
  if (command.command === 'config') {
    await runConfigCommand(command.configCommand, config);
    return;
  }
  const identity = readPublicLinkRuntimeIdentity();
  await assertNoPendingUpdate(config.filePath);
  if (command.command === 'pair') {
    const existing = await config.load();
    const code = command.stdinCode ? await readPairingCodeFromStdin() : await askPublicLinkQuestion('设备配对码（输入不回显）：', true);
    const paired = await createPublicLinkApi().pair(command.serverUrl, assertIdentifier(code?.trim(), 'pairing code'), existing?.deviceName ?? 'Cekai Link device', identity);
    const compatibilityPath = process.env.CEKAI_LINK_COMPATIBILITY_PATH?.trim() || existing?.compatibilityPath;
    await config.save({ version: 1, serverUrl: command.serverUrl, credential: paired.credential, workerId: paired.workerId, deviceId: paired.deviceId, deviceName: existing?.deviceName ?? 'Cekai Link device', ...(existing?.workspace ? { workspace: existing.workspace } : {}), ...(existing?.knowledgeBase ? { knowledgeBase: existing.knowledgeBase } : {}), ...(existing?.codex ? { codex: existing.codex } : {}), ...(compatibilityPath ? { compatibilityPath } : {}) });
    process.stdout.write(JSON.stringify({ ok: true, paired: true, workerId: paired.workerId, deviceId: paired.deviceId }) + '\n');
    return;
  }
  if (command.command === 'workspace-add') {
    const current = await config.load();
    if (!current) throw new Error('Cekai Link is not paired; run pair or setup first');
    const validated = await validatePublicLinkWorkspace(command.directory);
    const registered = await createPublicLinkApi().registerWorkspace(current.serverUrl, current.credential, validated);
    await config.save({ ...current, workspace: { ...validated, ...registered } });
    process.stdout.write(JSON.stringify({ ok: true, registered: true, projectId: registered.projectId, replicaId: registered.replicaId }) + '\n');
    return;
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try { await createPublicLinkRuntime({ identity }).serve(controller.signal); }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
}

async function readPairingCodeFromStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('Use setup or hidden terminal input; --code-stdin requires a trusted input pipe');
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString('utf8');
    if (input.length > 258) throw new Error('Pairing code input is invalid');
  }
  return assertIdentifier(input.replace(/\r?\n$/, ''), 'pairing code');
}

async function runConfigCommand(cmd: PublicConfigCommand, config: ReturnType<typeof createPublicLinkConfigStore>): Promise<void> {
  const current = await config.load();
  const formatCodex = (codex: NonNullable<typeof current>['codex']) => ({
    model: codex?.model ?? 'inherit',
    reasoningEffort: codex?.reasoningEffort ?? 'low',
    isolateMcpServers: codex?.isolateMcpServers ?? true,
    provider: {
      mode: codex?.provider?.mode ?? 'inherit',
      baseUrl: codex?.provider?.baseUrl ?? '',
      hasApiKey: Boolean(codex?.provider?.apiKey),
      wireApi: codex?.provider?.wireApi ?? 'responses'
    }
  });
  if (cmd.action === 'show') {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      configured: Boolean(current?.codex),
      codex: formatCodex(current?.codex)
    })}\n`);
    return;
  }
  if (!current) throw new Error('Cekai Link is not paired; run pair or setup first');
  const nextModel = cmd.model?.toLowerCase() === 'inherit' ? undefined : (cmd.model ?? current.codex?.model);
  const nextProvider = cmd.providerMode === 'inherit'
    ? (current.codex?.provider
        ? (current.codex.provider.baseUrl || current.codex.provider.apiKey
            ? { ...current.codex.provider, mode: 'inherit' as const }
            : undefined)
        : undefined)
    : current.codex?.provider;
  const nextCodex = {
    ...(nextModel !== undefined ? { model: nextModel } : {}),
    ...(cmd.reasoningEffort !== undefined
      ? { reasoningEffort: cmd.reasoningEffort }
      : current.codex?.reasoningEffort !== undefined ? { reasoningEffort: current.codex.reasoningEffort } : {}),
    ...(cmd.isolateMcpServers !== undefined
      ? { isolateMcpServers: cmd.isolateMcpServers }
      : current.codex?.isolateMcpServers !== undefined ? { isolateMcpServers: current.codex.isolateMcpServers } : {}),
    ...(nextProvider ? { provider: nextProvider } : {})
  };
  await config.save({ ...current, codex: nextCodex });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    codex: formatCodex(nextCodex),
    note: 'Saved. Running cekai-link service hot-reloads idle Codex automatically within 2s (no restart required).'
  })}\n`);
}

async function runKbCommand(kb: PublicKbCommand, config: ReturnType<typeof createPublicLinkConfigStore>): Promise<void> {
  const indexPath = defaultPublicLinkKbIndexPath(config.filePath);
  if (kb.action === 'set') {
    const current = await config.load();
    if (!current) throw new Error('Cekai Link is not paired; run pair or setup first');
    const knowledgeBase = await validatePublicLinkKnowledgeBase(kb.directory, {
      ...(kb.name ? { name: kb.name } : {}),
      ...(kb.projectScope ? { projectScope: kb.projectScope } : {})
    });
    await config.save({ ...current, knowledgeBase });
    const synced = await syncKnowledgeBaseIndex({ config: knowledgeBase, indexPath, mode: 'full' });
    process.stdout.write(`${JSON.stringify({
      ok: true, configured: true, name: knowledgeBase.name,
      docCount: synced.index.stats.docCount, activeDocCount: synced.index.stats.activeDocCount,
      chunkCount: synced.index.stats.chunkCount, projectCount: synced.index.projects.length,
      durationMs: synced.durationMs, indexedAt: synced.index.indexedAt
    })}\n`);
    return;
  }
  if (kb.action === 'unset') {
    const current = await config.load();
    if (!current) throw new Error('Cekai Link is not paired; run pair or setup first');
    const { knowledgeBase: _removed, ...rest } = current;
    await config.save(rest);
    await rm(indexPath, { force: true });
    process.stdout.write(`${JSON.stringify({ ok: true, configured: false })}\n`);
    return;
  }
  if (kb.action === 'status') {
    const current = await config.load();
    if (!current?.knowledgeBase) {
      process.stdout.write(`${JSON.stringify({ ok: true, configured: false })}\n`);
      return;
    }
    const index = await readKnowledgeBaseIndex(indexPath);
    const matching = index && index.rootIdentity === current.knowledgeBase.rootIdentity ? index : undefined;
    process.stdout.write(`${JSON.stringify({
      ok: true, configured: true, name: current.knowledgeBase.name,
      indexed: Boolean(matching),
      ...(matching ? {
        docCount: matching.stats.docCount,
        activeDocCount: matching.stats.activeDocCount,
        chunkCount: matching.stats.chunkCount,
        projectCount: matching.projects.length,
        lastIndexedAt: matching.indexedAt
      } : {})
    })}\n`);
    return;
  }
  if (kb.action === 'sync') {
    const current = await config.load();
    if (!current?.knowledgeBase) throw new Error('Knowledge base is not configured; run cekai-link kb set --path <dir> first');
    const synced = await syncKnowledgeBaseIndex({ config: current.knowledgeBase, indexPath, mode: kb.full ? 'full' : 'incremental' });
    process.stdout.write(`${JSON.stringify({
      ok: true, name: current.knowledgeBase.name, mode: synced.mode,
      docCount: synced.index.stats.docCount, activeDocCount: synced.index.stats.activeDocCount,
      chunkCount: synced.index.stats.chunkCount, added: synced.added, updated: synced.updated,
      removed: synced.removed, unchanged: synced.unchanged, durationMs: synced.durationMs,
      indexedAt: synced.index.indexedAt
    })}\n`);
    return;
  }
  if (kb.action === 'search') {
    let index;
    let preferredScope = kb.scope;
    if (kb.directory) {
      const ephemeral = await validatePublicLinkKnowledgeBase(kb.directory);
      index = (await syncKnowledgeBaseIndex({ config: ephemeral, mode: 'full' })).index;
    } else {
      const current = await config.load();
      if (!current?.knowledgeBase) throw new Error('Knowledge base is not configured; run cekai-link kb set --path <dir> or pass --path <dir>');
      const synced = await syncKnowledgeBaseIndex({ config: current.knowledgeBase, indexPath, mode: 'incremental' });
      index = synced.index;
      if (!preferredScope) {
        preferredScope = resolveKnowledgeBaseProjectScope({
          index,
          workspaceRoot: current.workspace?.canonicalRoot,
          configuredScope: current.knowledgeBase.projectScope
        }).scope;
      }
    }
    const hits = searchKnowledgeBase(index, {
      query: kb.query,
      ...(preferredScope ? { scope: preferredScope } : {}),
      includeRaw: kb.includeRaw,
      ...(kb.limit !== undefined ? { limit: kb.limit } : {})
    });
    process.stdout.write(`${JSON.stringify({ ok: true, vaultName: index.vaultName, ...(preferredScope ? { preferredScope } : {}), hits }, null, 2)}\n`);
    return;
  }
  if (kb.action === 'mcp') {
    if (kb.directory) {
      const ephemeral = await validatePublicLinkKnowledgeBase(kb.directory);
      await runPublicKbMcpStdioServer({ config: ephemeral });
      return;
    }
    const current = await config.load();
    if (!current?.knowledgeBase) throw new Error('Knowledge base is not configured; run cekai-link kb set --path <dir> or pass --path <dir>');
    await runPublicKbMcpStdioServer({
      config: current.knowledgeBase,
      indexPath,
      defaultWorkspaceRoot: current.workspace?.canonicalRoot
    });
  }
}

function formatSnapshot(snapshot: Awaited<ReturnType<typeof readPublicLinkSnapshot>>): string {
  const kbLine = snapshot.knowledgeBase.configured
    ? `知识库：${snapshot.knowledgeBase.name ?? '已挂载'}（${snapshot.knowledgeBase.status}${snapshot.knowledgeBase.docCount !== undefined ? `，${snapshot.knowledgeBase.docCount} 篇 / ${snapshot.knowledgeBase.chunkCount ?? 0} 段` : ''}）`
    : '知识库：未挂载';
  return [
    'Cekai Link',
    `状态：${snapshot.overall}`,
    `配对：${snapshot.setup.pairing}`,
    `工作区：${snapshot.setup.workspaceRegistration}`,
    `会话绑定：${snapshot.setup.conversationBinding}`,
    kbLine,
    `运行：${snapshot.runtime.launcher} / 引擎 ${snapshot.runtime.engine}`,
    ...(snapshot.runtime.localUiUrl ? [`本机面板：${snapshot.runtime.localUiUrl}`] : []),
    `版本：${snapshot.release.publicSourceRevision ?? snapshot.release.runningRevision ?? '不可用'} / artifact ${snapshot.release.artifactIntegrity}`,
    `Central：${snapshot.release.centralCompatibility}`,
    `下一步：${snapshot.nextAction.label}`,
    `原因：${snapshot.nextAction.reason}`
  ].join('\n') + '\n';
}

if (process.argv[1] && realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'cekai-link failed'}\n`);
    process.exitCode = 1;
  });
}
