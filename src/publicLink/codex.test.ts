import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createPublicCodexConnection,
  createPublicCodexRuntime,
  CUSTOM_CODEX_PROVIDER_ENV_KEY,
  CUSTOM_CODEX_PROVIDER_ID,
  publicCodexLaunchSpec,
  publicDeveloperInstructions,
  readConfiguredCodexMcpServerNames,
  readPublicCodexInstallation,
  testCustomCodexProviderConnection,
  type PublicCodexConnection
} from './codex.js';

function connectionFixture(options: { deferTurnStart?: boolean; emitBeforeTurnStartResponse?: boolean } = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const listeners = new Set<(method: string, params: unknown) => void>();
  let resolveTurnStart: ((value: unknown) => void) | undefined;
  let closeResolve!: (error?: Error) => void;
  const closed = new Promise<Error | undefined>((resolve) => { closeResolve = resolve; });
  const emitTurnEvents = () => {
    for (const listener of listeners) {
      listener('turn/started', { threadId: 'thread', turn: { id: 'turn', status: 'inProgress' } });
      listener('item/completed', { threadId: 'thread', turnId: 'turn', item: { id: 'item', type: 'agentMessage', phase: 'final_answer', text: 'exact answer' } });
      listener('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
    }
  };
  const connection: PublicCodexConnection = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === 'initialize') return {};
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'turn/start') {
        if (options.emitBeforeTurnStartResponse) emitTurnEvents();
        else if (!options.deferTurnStart) queueMicrotask(emitTurnEvents);
        if (options.deferTurnStart) return await new Promise((resolve) => { resolveTurnStart = resolve; });
        return { turn: { id: 'turn' } };
      }
      return {};
    },
    async notify() {},
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    closed,
    async close() { closeResolve(); }
  };
  return { connection, calls, resolveTurnStart: () => resolveTurnStart?.({ turn: { id: 'turn' } }) };
}

describe('public Link Codex adapter', () => {
  it('checks the exact executable and Node launcher without starting a model or reading auth', () => {
    expect(readPublicCodexInstallation({ executable: process.execPath, prefixArgs: [] })).toBe('found');
    expect(readPublicCodexInstallation({ executable: process.execPath, prefixArgs: ['missing-codex-launcher-fixture.js'] })).toBe('missing');
    expect(readPublicCodexInstallation({ executable: 'missing-codex-fixture-command', prefixArgs: [] })).toBe('missing');
  });
  it('pins read-only sandbox and never-approval while forwarding the question unchanged', async () => {
    const fixture = connectionFixture();
    const runtime = createPublicCodexRuntime({ connect: vi.fn(async () => fixture.connection) });
    await expect(runtime.runTurn({ workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'raw question', timeoutMs: 2_000 }))
      .resolves.toBe('exact answer');
    const thread = fixture.calls.find((call) => call.method === 'thread/start')?.params;
    const turn = fixture.calls.find((call) => call.method === 'turn/start')?.params;
    expect(thread).toMatchObject({ cwd: '/workspace', sandbox: 'read-only', approvalPolicy: 'never' });
    expect(turn.input[0].text).toBe('raw question');
    expect(thread.developerInstructions).toContain('只读');
  });

  it('adds loopback cekai-kb MCP launch overrides and KB guidance only when configured', () => {
    const plain = publicCodexLaunchSpec({ codexConfigPath: '/nonexistent/codex-config.toml' });
    expect(plain.args.join(' ')).not.toContain('cekai-kb');
    expect(plain.args).toContain('model_reasoning_effort="low"');
    const withKb = publicCodexLaunchSpec({ kbMcpUrl: 'http://127.0.0.1:45678/mcp/token123', codexConfigPath: '/nonexistent/codex-config.toml' });
    expect(withKb.args).toContain('mcp_servers.cekai-kb.url="http://127.0.0.1:45678/mcp/token123"');
    expect(withKb.args).toContain('mcp_servers.cekai-kb.required=false');
    const instructions = publicDeveloperInstructions({ name: 'cekai-doc', projectName: '策凯平台', entryDocPath: '10-项目/策凯平台/项目入口.md' });
    expect(instructions).toContain('cekai-kb');
    expect(instructions).toContain('策凯平台');
    expect(instructions).toContain('90-原始资料/');
  });

  it('disables configured non-cekai-kb global MCP servers and supports reasoning effort overrides', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cekai-codex-cfg-'));
    const cfgPath = path.join(dir, 'config.toml');
    try {
      await writeFile(cfgPath, [
        'model = "gpt-6.1-sol"',
        'model_reasoning_effort = "xhigh"',
        '[mcp_servers]',
        '[mcp_servers.computer-use]',
        'command = "demo"',
        '[mcp_servers.node_repl]',
        'command = "demo"',
        '[mcp_servers.node_repl.env]',
        'SECRET = "do-not-read"',
        '[mcp_servers."custom.tool"]',
        'command = "demo"',
        '[mcp_servers.cekai-kb]',
        'url = "http://127.0.0.1:1/mcp"'
      ].join('\n'), 'utf8');

      expect(readConfiguredCodexMcpServerNames(cfgPath)).toEqual(['computer-use', 'node_repl', 'custom.tool', 'cekai-kb']);

      const isolated = publicCodexLaunchSpec({ kbMcpUrl: 'http://127.0.0.1:45678/mcp/tok', model: 'gpt-5-mini', codexConfigPath: cfgPath });
      expect(isolated.args).toContain('model="gpt-5-mini"');
      expect(isolated.args).toContain('model_reasoning_effort="low"');
      expect(isolated.args).toContain('mcp_servers.computer-use.enabled=false');
      expect(isolated.args).toContain('mcp_servers.node_repl.enabled=false');
      expect(isolated.args).toContain('mcp_servers."custom.tool".enabled=false');
      expect(isolated.args).not.toContain('mcp_servers.cekai-kb.enabled=false');
      expect(isolated.args).toContain('mcp_servers.cekai-kb.url="http://127.0.0.1:45678/mcp/tok"');

      const inherited = publicCodexLaunchSpec({ model: 'inherit', reasoningEffort: 'inherit', isolateMcpServers: false, codexConfigPath: cfgPath });
      expect(inherited.args.join(' ')).not.toContain('model=');
      expect(inherited.args.join(' ')).not.toContain('model_reasoning_effort');
      expect(inherited.args.join(' ')).not.toContain('.enabled=false');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('injects custom provider overrides via -c and passes API key only through child env, never argv', async () => {
    const spec = publicCodexLaunchSpec({
      model: 'gpt-5-mini',
      reasoningEffort: 'low',
      provider: {
        mode: 'custom',
        baseUrl: 'https://relay.example.test/v1/',
        apiKey: 'sk-super-secret-relay-key',
        wireApi: 'responses'
      },
      codexConfigPath: '/nonexistent/codex-config.toml'
    });
    expect(spec.args).toContain(`model_provider="${CUSTOM_CODEX_PROVIDER_ID}"`);
    expect(spec.args).toContain(`model_providers.${CUSTOM_CODEX_PROVIDER_ID}.base_url="https://relay.example.test/v1"`);
    expect(spec.args).toContain(`model_providers.${CUSTOM_CODEX_PROVIDER_ID}.wire_api="responses"`);
    expect(spec.args).toContain(`model_providers.${CUSTOM_CODEX_PROVIDER_ID}.requires_openai_auth=false`);
    expect(spec.args).toContain(`model_providers.${CUSTOM_CODEX_PROVIDER_ID}.env_key="${CUSTOM_CODEX_PROVIDER_ENV_KEY}"`);
    expect(spec.args.join(' ')).not.toContain('sk-super-secret-relay-key');
    expect(spec.env).toEqual({ [CUSTOM_CODEX_PROVIDER_ENV_KEY]: 'sk-super-secret-relay-key' });

    const inheritedSpec = publicCodexLaunchSpec({
      model: 'gpt-5-mini',
      provider: {
        mode: 'inherit',
        baseUrl: 'https://relay.example.test/v1',
        apiKey: 'sk-super-secret-relay-key'
      },
      codexConfigPath: '/nonexistent/codex-config.toml'
    });
    expect(inheritedSpec.args.join(' ')).not.toContain('model_provider=');
    expect(inheritedSpec.env).toBeUndefined();

    // Verify testCustomCodexProviderConnection hits /responses with Bearer header and redacts key on errors
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'resp_1' }), { status: 200 }));
    const okRes = await testCustomCodexProviderConnection({
      baseUrl: 'https://relay.example.test/v1/',
      model: 'gpt-5-mini',
      apiKey: 'sk-super-secret-relay-key',
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://relay.example.test/v1/responses',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({ authorization: 'Bearer sk-super-secret-relay-key' })
      })
    );

    const errFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Invalid key sk-super-secret-relay-key' } }), { status: 401 }));
    const errRes = await testCustomCodexProviderConnection({
      baseUrl: 'https://relay.example.test/v1',
      model: 'gpt-5-mini',
      apiKey: 'sk-super-secret-relay-key',
      fetchImpl: errFetch as unknown as typeof fetch
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.status).toBe(401);
    expect(errRes.error).not.toContain('sk-super-secret-relay-key');
    expect(errRes.error).toContain('[redacted]');

    // Verify catch exception messages also redact apiKey
    const throwFetch = vi.fn(async () => {
      throw new Error('Upstream gateway rejected Bearer sk-super-secret-relay-key');
    });
    const throwRes = await testCustomCodexProviderConnection({
      baseUrl: 'https://relay.example.test/v1',
      model: 'gpt-5-mini',
      apiKey: 'sk-super-secret-relay-key',
      fetchImpl: throwFetch as unknown as typeof fetch
    });
    expect(throwRes.ok).toBe(false);
    expect(throwRes.error).not.toContain('sk-super-secret-relay-key');
    expect(throwRes.error).toContain('[redacted]');

    // Verify bounded 4096-byte error body stream read cancels oversized streams
    let streamCanceled = false;
    let pulledChunks = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(2048).fill(65));
      },
      cancel() {
        streamCanceled = true;
      }
    });
    const hugeRes = await testCustomCodexProviderConnection({
      baseUrl: 'https://relay.example.test/v1',
      model: 'gpt-5-mini',
      apiKey: 'sk-super-secret-relay-key',
      fetchImpl: (async () => new Response(hugeStream, { status: 502 })) as unknown as typeof fetch
    });
    expect(hugeRes.ok).toBe(false);
    expect(hugeRes.status).toBe(502);
    expect(streamCanceled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(3);
  });

  it('invalidates in-flight starting attempts on close() so stale V1 never wins over V2 or leaks an orphan child', async () => {
    let resolveV1Connect!: (conn: PublicCodexConnection) => void;
    const v1ConnectPromise = new Promise<PublicCodexConnection>((resolve) => { resolveV1Connect = resolve; });
    const v1 = connectionFixture();
    const v1CloseSpy = vi.spyOn(v1.connection, 'close');
    const v2 = connectionFixture();
    const v2CloseSpy = vi.spyOn(v2.connection, 'close');

    let attempt = 0;
    const runtime = createPublicCodexRuntime({
      connect: vi.fn(() => {
        attempt += 1;
        return attempt === 1 ? v1ConnectPromise : Promise.resolve(v2.connection);
      })
    });

    const p1 = runtime.start();
    expect(runtime.health().state).toBe('starting');

    // Hot-reload closes while V1 connect is still in-flight, then starts V2
    await runtime.close();
    expect(runtime.health().state).toBe('stopped');

    await runtime.start();
    expect(runtime.health().state).toBe('ready');

    // Now stale V1 settles: must be closed immediately and never overwrite V2
    resolveV1Connect(v1.connection);
    await expect(p1).rejects.toThrow('superseded');
    expect(v1CloseSpy).toHaveBeenCalledOnce();
    expect(v2CloseSpy).not.toHaveBeenCalled();
    expect(runtime.health().state).toBe('ready');

    await expect(
      runtime.runTurn({ workspaceKey: 'ws', bindingRef: 'bind', cwd: '/ws', request: 'check v2', timeoutMs: 2_000 })
    ).resolves.toBe('exact answer');
    expect(v2.calls.some((c) => c.method === 'turn/start')).toBe(true);
    expect(v1.calls.some((c) => c.method === 'turn/start')).toBe(false);
    await runtime.close();
  });

  it('reuses one Codex thread per registered workspace but starts a new turn', async () => {
    const fixture = connectionFixture();
    const runtime = createPublicCodexRuntime({ connect: async () => fixture.connection });
    await runtime.runTurn({ workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'first', timeoutMs: 2_000 });
    await runtime.runTurn({ workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'second', timeoutMs: 2_000 });
    expect(fixture.calls.filter((call) => call.method === 'thread/start')).toHaveLength(1);
    expect(fixture.calls.filter((call) => call.method === 'turn/start')).toHaveLength(2);
  });

  it('buffers notifications emitted before the turn/start response identifies the turn', async () => {
    const fixture = connectionFixture({ emitBeforeTurnStartResponse: true });
    const runtime = createPublicCodexRuntime({ connect: async () => fixture.connection });
    await expect(runtime.runTurn({ workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'question', timeoutMs: 2_000 }))
      .resolves.toBe('exact answer');
  });

  it('interrupts a turn when cancellation precedes the turn/start response', async () => {
    const fixture = connectionFixture({ deferTurnStart: true });
    const runtime = createPublicCodexRuntime({ connect: async () => fixture.connection });
    const controller = new AbortController();
    const pending = runtime.runTurn({ workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'question', timeoutMs: 2_000, signal: controller.signal });
    await vi.waitFor(() => expect(fixture.calls.some((call) => call.method === 'turn/start')).toBe(true));
    controller.abort(new Error('owner canceled'));
    await expect(pending).rejects.toThrow('owner canceled');
    fixture.resolveTurnStart();
    await vi.waitFor(() => expect(fixture.calls.some((call) => call.method === 'turn/interrupt')).toBe(true));
  });

  it('isolates different Central conversations even when their workspace is identical', async () => {
    const fixture = connectionFixture();
    const runtime = createPublicCodexRuntime({ connect: async () => fixture.connection });
    for (const bindingRef of ['conversation-one', 'conversation-two', 'conversation-one']) {
      await runtime.runTurn({ workspaceKey: 'workspace', bindingRef, cwd: '/workspace', request: 'question', timeoutMs: 2_000 });
    }
    expect(fixture.calls.filter((call) => call.method === 'thread/start')).toHaveLength(2);
    await runtime.close();
  });

  it('allows a new isolated attempt after the owned connection failed to start', async () => {
    const fixture = connectionFixture();
    const connect = vi.fn().mockRejectedValueOnce(new Error('fixture startup failure')).mockResolvedValue(fixture.connection);
    const runtime = createPublicCodexRuntime({ connect });
    const input = { workspaceKey: 'workspace', bindingRef: 'binding', cwd: '/workspace', request: 'question', timeoutMs: 2_000 };
    await expect(runtime.runTurn(input)).rejects.toThrow('fixture startup failure');
    await expect(runtime.runTurn(input)).resolves.toBe('exact answer');
    expect(connect).toHaveBeenCalledTimes(2);
    await runtime.close();
  });

  it('drains a real child stderr pipe without retaining data, then stops only that child', async () => {
    const script = `process.stderr.write('x'.repeat(4*1024*1024),()=>{require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const message=JSON.parse(line);process.stdout.write(JSON.stringify({id:message.id,result:{ready:true}})+'\\n');});});`;
    const connection = await createPublicCodexConnection({ executable: process.execPath, args: ['-e', script] }, 500);
    try { await expect(connection.request('fixture', {})).resolves.toEqual({ ready: true }); }
    finally { await connection.close(); }
  }, 10_000);

  it.skipIf(process.platform === 'win32')('bounds POSIX shutdown when the owned child ignores SIGTERM', async () => {
    const script = `process.on('SIGTERM',()=>{});require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const message=JSON.parse(line);process.stdout.write(JSON.stringify({id:message.id,result:{}})+'\\n');});`;
    const connection = await createPublicCodexConnection({ executable: process.execPath, args: ['-e', script] }, 100);
    try { await connection.request('fixture', {}); }
    finally { await connection.close(); }
    await expect(connection.closed).resolves.toBeInstanceOf(Error);
  });
});
