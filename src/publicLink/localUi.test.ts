import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPublicLinkConfigStore } from './config.js';
import { validatePublicLinkKnowledgeBase } from './kbIndex.js';
import { startPublicLinkLocalUiServer, type PublicLinkLocalUiHandle } from './localUi.js';
import type { PublicLinkConfig } from './protocol.js';

const roots: string[] = [];
const handles: PublicLinkLocalUiHandle[] = [];

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close()));
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe('public Link local loopback UI server', () => {
  it('serves HTML & non-secret state, enforces Host/Origin/token CSRF protection, hot-reloads Codex config, and syncs/searches KB', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cekai-local-ui-'));
    roots.push(root);
    const vaultRoot = path.join(root, 'cekai-doc');
    await mkdir(path.join(vaultRoot, '10-项目/门店经营助手'), { recursive: true });
    await writeFile(
      path.join(vaultRoot, '10-项目/门店经营助手/项目入口.md'),
      '---\ntitle: 门店经营助手入口\nstatus: active\nscope: store-assistant\n---\n# 客户群体\n面向重视老客复购的实体门店老板。\n',
      'utf8'
    );
    const codexCfg = path.join(root, 'codex-config.toml');
    await writeFile(
      codexCfg,
      'model_provider = "custom"\nmodel = "gpt-6.1-sol"\nmodel_reasoning_effort = "xhigh"\n[mcp_servers.computer-use]\ncommand = "demo"\n[mcp_servers.node_repl]\ncommand = "demo"\n',
      'utf8'
    );

    const kb = await validatePublicLinkKnowledgeBase(vaultRoot);
    const configPath = path.join(root, 'config.json');
    const runtimePath = path.join(root, 'runtime.json');
    const configStore = createPublicLinkConfigStore(configPath);
    const savedConfig: PublicLinkConfig = {
      version: 1,
      serverUrl: 'https://central.example.test',
      credential: 'super-secret-bearer-token-do-not-leak',
      workerId: 'worker_1',
      deviceId: 'device_1',
      deviceName: 'local-mac',
      workspace: {
        replicaId: 'replica_1',
        projectId: 'project_1',
        workspaceId: 'workspace_1',
        rootIdentity: `sha256:${createHash('sha256').update('ws').digest('hex')}`,
        rootDigest: 'digest',
        canonicalRoot: root,
        os: 'macos',
        workspaceKind: 'folder'
      },
      knowledgeBase: kb
    };
    await configStore.save(savedConfig);

    const onCodexConfigUpdated = vi.fn<
      (codex: NonNullable<PublicLinkConfig['codex']>) => Promise<{ appliedImmediately: boolean; restartError?: string }>
    >(async () => ({ appliedImmediately: true }));
    const onKbSynced = vi.fn(async () => undefined);
    const testProviderConnection = vi.fn(async () => ({ ok: true, status: 200, latencyMs: 42 }));
    let recoveryTask: string | undefined = 'task-stuck-1';
    let codexHealthState: 'stopped' | 'starting' | 'ready' | 'busy' | 'failed' = 'ready';
    const clearRecoveryTask = vi.fn(async () => {
      const had = Boolean(recoveryTask);
      recoveryTask = undefined;
      return { cleared: had };
    });
    const readSnapshot = vi.fn(async () => ({
      schemaVersion: 1 as const,
      overall: 'ready' as const,
      setup: { installation: 'installed' as const, pairing: 'paired' as const, workspaceRegistration: 'registered' as const, conversationBinding: 'active' as const },
      runtime: { launcher: 'running' as const, heartbeat: 'fresh' as const, engine: 'ready' as const, codexInstallation: 'found' as const, lastFailure: null },
      release: { artifactMode: 'immutable' as const, artifactIntegrity: 'verified' as const, centralCompatibility: 'accepted' as const, centralDispatchReady: true },
      scope: { registeredProjectCount: 1 },
      sources: { localConfiguration: 'available' as const, central: 'available' as const },
      lifecycle: { service: 'enabled' as const, update: 'none' as const },
      knowledgeBase: { configured: true, name: kb.name, status: 'ready' as const, docCount: 1, activeDocCount: 1, chunkCount: 1 },
      nextAction: { code: 'ask-project-question' as const, label: 'Ask', reason: 'Ready' }
    }));

    const handle = await startPublicLinkLocalUiServer({
      configStore,
      runtimePath,
      ephemeralPort: true,
      codexConfigPath: codexCfg,
      getRuntimeStatus: () => ({
        state: 'running',
        pid: process.pid,
        sequence: 42,
        updatedAt: new Date().toISOString()
      }),
      getCodexHealth: () => ({ state: codexHealthState, activeTurn: false }),
      getRecoveryTask: () => recoveryTask,
      clearRecoveryTask,
      getKbMcp: () => undefined,
      onCodexConfigUpdated,
      onKbSynced,
      testProviderConnection,
      readSnapshot
    });
    expect(handle).toBeDefined();
    handles.push(handle!);

    // 1. GET / serves strict CSP HTML without exposing credential, with fixed template invariants
    const page = await fetch(`${handle!.url}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const html = await page.text();
    expect(html).toContain('Cekai Link 本机面板');
    expect(html).not.toContain('super-secret-bearer-token');
    expect(html).toContain('hit.docPath || hit.relativePath');
    expect(html).toContain('hit.headingPath || hit.heading');
    expect(html).toContain('if (!formDirty)');
    expect(html).not.toContain('formInitialized');
    // Ensure #clearApiKeyWrap is outside #customProviderBox so users can clear stored keys in inherit mode
    const customBoxEnd = html.indexOf('<div id="apiKeyMetaRow"');
    const clearWrapPos = html.indexOf('id="clearApiKeyWrap"');
    expect(customBoxEnd).toBeGreaterThan(0);
    expect(clearWrapPos).toBeGreaterThan(customBoxEnd);

    // 2. GET /api/local/state requires X-Cekai-Local-Token and rejects cross-site requests
    const unauthStateRes = await fetch(`${handle!.url}/api/local/state`);
    expect(unauthStateRes.status).toBe(403);
    const crossSiteStateRes = await fetch(`${handle!.url}/api/local/state`, {
      headers: { 'x-cekai-local-token': handle!.token, 'sec-fetch-site': 'cross-site' }
    });
    expect(crossSiteStateRes.status).toBe(403);

    const stateHeaders = { 'x-cekai-local-token': handle!.token };
    const stateRes = await fetch(`${handle!.url}/api/local/state`, { headers: stateHeaders });
    expect(stateRes.status).toBe(200);
    const stateText = await stateRes.text();
    expect(stateText).not.toContain('super-secret-bearer-token');
    const state = JSON.parse(stateText);
    expect(state.codexHealth).toEqual({ state: 'ready', activeTurn: false });
    expect(state.codexDefaults).toEqual({
      defaultProvider: 'custom',
      defaultModel: 'gpt-6.1-sol',
      defaultReasoningEffort: 'xhigh',
      globalMcpServers: ['computer-use', 'node_repl']
    });
    expect(state.recoveryTask).toBe('task-stuck-1');
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    // Polling GET /api/local/state again within 10s reuses cached snapshot
    const cachedStateRes = await fetch(`${handle!.url}/api/local/state`, { headers: stateHeaders });
    expect(cachedStateRes.status).toBe(200);
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    // 3. Cross-origin or missing-token POST must be rejected 403
    const badOrigin = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-cekai-local-token': handle!.token, 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'low' })
    });
    expect(badOrigin.status).toBe(403);

    const badToken = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers: { origin: handle!.url, 'x-cekai-local-token': 'wrong', 'content-type': 'application/json' },
      body: JSON.stringify({ reasoningEffort: 'low' })
    });
    expect(badToken.status).toBe(403);

    // 4. Valid POST /api/local/codex-config persists to config.json and triggers hot-reload
    const headers = { origin: handle!.url, 'x-cekai-local-token': handle!.token, 'content-type': 'application/json' };
    const saveRes = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'gpt-5-mini', reasoningEffort: 'medium', isolateMcpServers: true })
    });
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toMatchObject({
      ok: true,
      appliedImmediately: true,
      codex: { model: 'gpt-5-mini', reasoningEffort: 'medium', isolateMcpServers: true }
    });
    expect(onCodexConfigUpdated).toHaveBeenCalledWith({
      model: 'gpt-5-mini',
      reasoningEffort: 'medium',
      isolateMcpServers: true
    });
    expect((await configStore.load())?.codex).toEqual({
      model: 'gpt-5-mini',
      reasoningEffort: 'medium',
      isolateMcpServers: true
    });

    // 5. KB sync & local search
    const syncRes = await fetch(`${handle!.url}/api/local/kb/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'full' })
    });
    expect(syncRes.status).toBe(200);
    expect(await syncRes.json()).toMatchObject({ ok: true, docCount: 1, activeDocCount: 1 });
    expect(onKbSynced).toHaveBeenCalledOnce();

    const searchRes = await fetch(`${handle!.url}/api/local/kb/search`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: '实体门店老板' })
    });
    expect(searchRes.status).toBe(200);
    const searchJson = await searchRes.json();
    expect(searchJson.ok).toBe(true);
    expect(searchJson.hits.length).toBeGreaterThan(0);

    // 6. Clear stuck recoveryTask
    const clearRes = await fetch(`${handle!.url}/api/local/recovery/clear`, {
      method: 'POST',
      headers,
      body: '{}'
    });
    expect(clearRes.status).toBe(200);
    expect(await clearRes.json()).toEqual({ ok: true, cleared: true });
    expect(clearRecoveryTask).toHaveBeenCalledOnce();

    // 7. Save custom provider connection: stores API key in local config.json, NEVER echoes it in state or POST response, preserves it on blank update, and supports connection test
    const customSaveRes = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-5-mini',
        reasoningEffort: 'low',
        isolateMcpServers: true,
        provider: {
          mode: 'custom',
          baseUrl: 'https://relay.example.test/v1/',
          apiKey: 'sk-local-only-secret-key',
          wireApi: 'responses'
        }
      })
    });
    expect(customSaveRes.status).toBe(200);
    const customSaveText = await customSaveRes.text();
    expect(customSaveText).not.toContain('sk-local-only-secret-key');
    expect(JSON.parse(customSaveText)).toMatchObject({
      ok: true,
      codex: {
        model: 'gpt-5-mini',
        provider: {
          mode: 'custom',
          baseUrl: 'https://relay.example.test/v1',
          hasApiKey: true,
          wireApi: 'responses'
        }
      }
    });
    expect((await configStore.load())?.codex?.provider?.apiKey).toBe('sk-local-only-secret-key');

    const stateAfterCustomText = await (await fetch(`${handle!.url}/api/local/state`, { headers: stateHeaders })).text();
    expect(stateAfterCustomText).not.toContain('sk-local-only-secret-key');
    expect(JSON.parse(stateAfterCustomText).codex.provider).toEqual({
      mode: 'custom',
      baseUrl: 'https://relay.example.test/v1',
      hasApiKey: true,
      wireApi: 'responses'
    });
    expect(readSnapshot).toHaveBeenCalledTimes(2);

    // Test connection uses saved API key ONLY when normalized baseUrl matches
    const testRes = await fetch(`${handle!.url}/api/local/codex-test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ baseUrl: 'https://RELAY.example.test/v1/', model: 'gpt-5-mini', apiKey: '' })
    });
    expect(testRes.status).toBe(200);
    expect(await testRes.json()).toEqual({ ok: true, status: 200, latencyMs: 42 });
    expect(testProviderConnection).toHaveBeenLastCalledWith({
      baseUrl: 'https://relay.example.test/v1',
      model: 'gpt-5-mini',
      apiKey: 'sk-local-only-secret-key'
    });

    // Changing baseUrl without typing a new apiKey MUST NOT send the old gateway's saved API key
    const testNewUrlRes = await fetch(`${handle!.url}/api/local/codex-test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ baseUrl: 'https://other-gateway.example.test/v1', model: 'gpt-5-mini', apiKey: '' })
    });
    expect(testNewUrlRes.status).toBe(200);
    expect(testProviderConnection).toHaveBeenLastCalledWith({
      baseUrl: 'https://other-gateway.example.test/v1',
      model: 'gpt-5-mini'
    });

    // Saving a different HTTPS baseUrl without a new apiKey must fail validation instead of binding old key
    const changedHttpsSave = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-5-mini',
        provider: { mode: 'custom', baseUrl: 'https://other-gateway.example.test/v1', apiKey: '' }
      })
    });
    expect(changedHttpsSave.status).toBe(400);
    expect((await configStore.load())?.codex?.provider?.baseUrl).toBe('https://relay.example.test/v1');

    // Switching to inherit with an invalid hidden draft baseUrl does not fail validation and preserves valid saved URL/key
    onCodexConfigUpdated.mockResolvedValueOnce({ appliedImmediately: false, restartError: 'Codex restart failed' });
    codexHealthState = 'failed';
    const inheritDraftRes = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'inherit',
        reasoningEffort: 'low',
        isolateMcpServers: true,
        provider: { mode: 'inherit', baseUrl: 'http://invalid-hidden-draft.example', apiKey: '' }
      })
    });
    expect(inheritDraftRes.status).toBe(200);
    expect(await inheritDraftRes.json()).toMatchObject({
      ok: true,
      appliedImmediately: false,
      restartError: 'Codex restart failed',
      codex: {
        provider: { mode: 'inherit', baseUrl: 'https://relay.example.test/v1', hasApiKey: true }
      }
    });

    // Switch back to inherit while clearing saved API key
    const inheritRes = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'inherit',
        reasoningEffort: 'low',
        isolateMcpServers: true,
        provider: { mode: 'inherit', baseUrl: '', clearApiKey: true }
      })
    });
    expect(inheritRes.status).toBe(200);
    expect((await configStore.load())?.codex?.provider).toBeUndefined();

    // Also verify loopback custom URL change never inherits a previous gateway's key
    await configStore.save({
      ...savedConfig,
      codex: {
        model: 'gpt-5-mini',
        provider: { mode: 'custom', baseUrl: 'https://relay.example.test/v1', apiKey: 'sk-old-secret', wireApi: 'responses' }
      }
    });
    const loopbackSwitchRes = await fetch(`${handle!.url}/api/local/codex-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: 'gpt-5-mini',
        provider: { mode: 'custom', baseUrl: 'http://127.0.0.1:18080/v1', apiKey: '' }
      })
    });
    expect(loopbackSwitchRes.status).toBe(200);
    expect((await configStore.load())?.codex?.provider).toEqual({
      mode: 'custom',
      baseUrl: 'http://127.0.0.1:18080/v1',
      wireApi: 'responses'
    });
  });
});
