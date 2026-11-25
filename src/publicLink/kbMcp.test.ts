import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePublicLinkKnowledgeBase } from './kbIndex.js';
import { startPublicKbMcpHttpServer } from './kbMcp.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function rpc(endpoint: string, body: unknown) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, json: response.status === 200 ? await response.json() as Record<string, unknown> : undefined };
}

describe('public Link cekai-kb loopback MCP server', () => {
  it('serves initialize, tools/list, and all 4 read-only KB tools over 127.0.0.1 with token path', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'cekai-kb-mcp-test-'));
    roots.push(scratch);
    const vaultRoot = path.join(scratch, 'vault');
    await mkdir(path.join(vaultRoot, '10-项目', '门店经营助手'), { recursive: true });
    await writeFile(path.join(vaultRoot, '10-项目', '门店经营助手', '项目入口.md'), [
      '---',
      'title: 门店经营助手入口',
      'type: project',
      'status: active',
      'scope: shop-assistant',
      '---',
      '# 核心目标',
      '帮助门店老板分析营收、复购与会员运营。关联 [[10-项目/门店经营助手/定价口径]]。'
    ].join('\n'));
    await writeFile(path.join(vaultRoot, '10-项目', '门店经营助手', '定价口径.md'), [
      '---',
      'title: 定价口径',
      'type: decision',
      'status: recorded',
      'scope: shop-assistant',
      'as_of: 2026-10-01',
      '---',
      '# 套餐说明',
      '基础版按年订阅，高级版包含多门店经营看板。'
    ].join('\n'));

    const kbConfig = await validatePublicLinkKnowledgeBase(vaultRoot);
    const server = await startPublicKbMcpHttpServer({
      config: kbConfig,
      indexPath: path.join(scratch, 'state', 'kb-index.json')
    });

    try {
      expect(server.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/);

      const wrongPath = await fetch(server.endpoint.replace(/\/mcp\/.+$/, '/mcp/wrong'), { method: 'POST', body: '{}' });
      expect(wrongPath.status).toBe(404);

      const wrongMethod = await fetch(server.endpoint, { method: 'GET' });
      expect(wrongMethod.status).toBe(405);

      const init = await rpc(server.endpoint, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
      expect(init.status).toBe(200);
      expect((init.json?.result as Record<string, unknown>).serverInfo).toEqual({ name: 'cekai-kb', version: '1.0.0' });

      const listed = await rpc(server.endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const listedTools = (listed.json?.result as { tools: Array<{ name: string; annotations?: Record<string, unknown> }> }).tools;
      expect(listedTools.map((t) => t.name)).toEqual(['kb_overview', 'kb_search', 'kb_read', 'kb_related']);
      for (const tool of listedTools) {
        expect(tool.annotations).toEqual({
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false
        });
      }

      const search = await rpc(server.endpoint, {
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'kb_search', arguments: { query: '多门店 订阅 定价' } }
      });
      const searchText = ((search.json?.result as { content: Array<{ text: string }> }).content[0]!).text;
      expect(searchText).toContain('定价口径.md');

      const read = await rpc(server.endpoint, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'kb_read', arguments: { docPath: '10-项目/门店经营助手/定价口径.md' } }
      });
      const readText = ((read.json?.result as { content: Array<{ text: string }> }).content[0]!).text;
      expect(readText).toContain('2026-10-01');
      expect(readText).toContain('高级版包含多门店经营看板');

      const related = await rpc(server.endpoint, {
        jsonrpc: '2.0', id: 5, method: 'tools/call',
        params: { name: 'kb_related', arguments: { docPath: '10-项目/门店经营助手/定价口径.md' } }
      });
      const relatedText = ((related.json?.result as { content: Array<{ text: string }> }).content[0]!).text;
      expect(relatedText).toContain('门店经营助手/项目入口.md');

      const blocked = await rpc(server.endpoint, {
        jsonrpc: '2.0', id: 6, method: 'tools/call',
        params: { name: 'kb_read', arguments: { docPath: '../../etc/passwd' } }
      });
      expect((blocked.json?.result as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });
});
