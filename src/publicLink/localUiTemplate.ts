/** Renders the self-contained loopback-only Cekai Link client console HTML. */
export function renderPublicLinkLocalUiHtml(localToken: string): string {
  const tokenJson = JSON.stringify(localToken);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cekai Link 本机面板</title>
<style>
  :root {
    --bg: #f4f6f9;
    --card: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #64748b;
    --accent: #2563eb;
    --accent-hover: #1d4ed8;
    --ok-bg: #dcfce7;
    --ok-fg: #166534;
    --warn-bg: #fef3c7;
    --warn-fg: #92400e;
    --err-bg: #fee2e2;
    --err-fg: #991b1b;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }
  .wrap { max-width: 980px; margin: 0 auto; padding: 24px 18px 48px; }
  header {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 12px; margin-bottom: 20px;
  }
  .title-block h1 { margin: 0; font-size: 22px; font-weight: 700; display: flex; align-items: center; gap: 10px; }
  .title-block p { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
  .badge {
    display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px;
    border-radius: 999px; font-size: 12px; font-weight: 600;
  }
  .badge.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .badge.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .badge.err { background: var(--err-bg); color: var(--err-fg); }
  .actions-row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  button {
    border: 1px solid var(--border); background: var(--card); color: var(--text);
    padding: 7px 14px; border-radius: 8px; font-size: 13px; font-weight: 500;
    cursor: pointer; transition: background .15s, border-color .15s;
  }
  button:hover:not(:disabled) { background: #f8fafc; border-color: #cbd5e1; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover:not(:disabled) { background: var(--accent-hover); }
  button.danger { background: #fff; border-color: #fca5a5; color: var(--err-fg); }
  button.danger:hover:not(:disabled) { background: #fef2f2; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px;
    padding: 18px; box-shadow: 0 1px 2px rgba(15, 23, 42, 0.04); margin-bottom: 16px;
  }
  .card h2 {
    margin: 0 0 12px; font-size: 15px; font-weight: 600;
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .kv { display: grid; grid-template-columns: 120px 1fr; gap: 8px 12px; font-size: 13px; }
  .kv .k { color: var(--muted); }
  .kv .v { word-break: break-all; font-family: var(--mono); font-size: 12.5px; }
  .kv .v.plain { font-family: inherit; font-size: 13px; }
  .alert {
    padding: 10px 14px; border-radius: 8px; font-size: 13px; margin-bottom: 14px;
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
  }
  .alert.err { background: var(--err-bg); color: var(--err-fg); }
  .alert.ok { background: var(--ok-bg); color: var(--ok-fg); }
  .alert.warn { background: var(--warn-bg); color: var(--warn-fg); }
  .hidden { display: none !important; }
  .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-bottom: 14px; }
  label.field { display: flex; flex-direction: column; gap: 5px; font-size: 13px; color: var(--muted); }
  label.field input, label.field select {
    padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px;
    font-size: 13px; color: var(--text); background: #fff;
  }
  label.checkbox { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; color: var(--text); cursor: pointer; margin: 6px 0 12px; }
  .hint { font-size: 12px; color: var(--muted); margin: 4px 0 12px; }
  .search-bar { display: flex; gap: 8px; margin-top: 12px; }
  .search-bar input {
    flex: 1; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; font-size: 13px;
  }
  .hits { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
  .hit {
    border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; background: #f8fafc;
  }
  .hit-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
  .hit-path { font-family: var(--mono); font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .hit-snippet { font-size: 12.5px; color: #334155; margin-top: 6px; white-space: pre-wrap; }
  .tag { font-size: 11px; padding: 1px 7px; border-radius: 999px; background: #e2e8f0; color: #334155; }
  #toast {
    position: fixed; right: 20px; bottom: 20px; max-width: 380px; padding: 10px 14px;
    border-radius: 10px; font-size: 13px; box-shadow: 0 8px 24px rgba(15,23,42,.16);
    background: #0f172a; color: #fff; opacity: 0; pointer-events: none; transition: opacity .2s;
  }
  #toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="title-block">
      <h1>Cekai Link 本机面板 <span id="overallBadge" class="badge warn">加载中...</span></h1>
      <p>仅监听本机回环（127.0.0.1），管理当前电脑的 Link 状态、Codex 参数与本地知识库，与云端 Central 控制台完全分离。</p>
    </div>
    <div class="actions-row">
      <button id="refreshBtn" type="button">立即刷新</button>
    </div>
  </header>

  <div id="recoveryAlert" class="alert err hidden">
    <span id="recoveryText">检测到未确认任务保护锁</span>
    <button id="clearRecoveryBtn" class="danger" type="button">清除恢复锁</button>
  </div>

  <div class="grid">
    <section class="card">
      <h2>运行状态与连接 <span id="engineBadge" class="badge warn">-</span></h2>
      <div class="kv">
        <div class="k">客户端版本</div><div id="vVersion" class="v">-</div>
        <div class="k">进程 PID</div><div id="vPid" class="v">-</div>
        <div class="k">心跳状态</div><div id="vHeartbeat" class="v plain">-</div>
        <div class="k">Central 准入</div><div id="vCentral" class="v plain">-</div>
        <div class="k">会话绑定</div><div id="vBinding" class="v plain">-</div>
        <div class="k">本机面板地址</div><div id="vUiUrl" class="v">-</div>
        <div class="k">工作区路径</div><div id="vWorkspace" class="v">-</div>
        <div class="k">最近异常</div><div id="vLastError" class="v plain">无</div>
      </div>
    </section>

    <section class="card">
      <h2>Codex 模型与连接 <span id="codexModeBadge" class="badge ok">跟随 cc-switch</span></h2>
      <div id="codexDefaultsHint" class="hint">正在读取本机 ~/.codex/config.toml 摘要...</div>
      <div class="form-grid">
        <label class="field">
          连接方式
          <select id="fProviderMode">
            <option value="inherit">跟随本机 Codex / cc-switch（默认）</option>
            <option value="custom">Link 独立自定义连接（不改 ~/.codex）</option>
          </select>
        </label>
        <label class="field">
          推理档位（reasoningEffort）
          <select id="fEffort">
            <option value="minimal">minimal（最快）</option>
            <option value="low">low（推荐均衡）</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
            <option value="xhigh">xhigh（最慢）</option>
            <option value="inherit">inherit（继承本机默认）</option>
          </select>
        </label>
      </div>
      <div id="customProviderBox" class="hidden" style="border:1px solid var(--border);border-radius:10px;padding:12px;margin-bottom:12px;background:#f8fafc;">
        <div class="form-grid" style="margin-bottom:8px;">
          <label class="field">
            Base URL（OpenAI Responses 兼容）
            <input id="fBaseUrl" type="url" placeholder="https://your-gateway/v1" autocomplete="off">
          </label>
          <label class="field">
            API Key（只写不回显，仅存本机）
            <input id="fApiKey" type="password" placeholder="sk-..." autocomplete="new-password">
          </label>
        </div>
        <div id="codexTestResult" class="hint hidden" style="margin:8px 0 0;"></div>
      </div>
      <div id="apiKeyMetaRow" class="hidden" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin:0 0 12px;padding:8px 12px;border:1px dashed var(--border);border-radius:8px;background:#f8fafc;">
        <span id="apiKeyStatusHint" class="hint" style="margin:0;">未保存 API Key</span>
        <label id="clearApiKeyWrap" class="checkbox hidden" style="margin:0;">
          <input id="fClearApiKey" type="checkbox">
          清除已保存 API Key
        </label>
      </div>
      <div class="form-grid">
        <label class="field">
          <span id="fModelLabel">模型覆盖（留空=继承本机默认）</span>
          <input id="fModel" type="text" placeholder="inherit（如 gpt-5-mini）" autocomplete="off">
        </label>
      </div>
      <label class="checkbox">
        <input id="fIsolateMcp" type="checkbox" checked>
        隔离本机无关全局 MCP（仅保留 cekai-kb，加速问答启动）
      </label>
      <div class="actions-row">
        <button id="testCodexBtn" class="hidden" type="button">测试连接</button>
        <button id="saveCodexBtn" class="primary" type="button">保存并立即热生效</button>
      </div>
    </section>
  </div>

  <section class="card">
    <h2>
      本地知识库（只读挂载）
      <span class="actions-row">
        <button id="kbSyncIncBtn" type="button">增量同步</button>
        <button id="kbSyncFullBtn" type="button">全量重建</button>
      </span>
    </h2>
    <div class="kv">
      <div class="k">挂载状态</div><div id="vKbStatus" class="v plain">-</div>
      <div class="k">知识库目录</div><div id="vKbPath" class="v">-</div>
      <div class="k">文档与分块</div><div id="vKbStats" class="v plain">-</div>
      <div class="k">最近索引时间</div><div id="vKbIndexedAt" class="v">-</div>
    </div>
    <div class="search-bar">
      <input id="kbQuery" type="text" placeholder="输入业务关键词试跑本地只读检索（例如：门店经营助手 客户群体）" autocomplete="off">
      <button id="kbSearchBtn" class="primary" type="button">本地检索试跑</button>
    </div>
    <div id="kbHits" class="hits"></div>
  </section>
</div>
<div id="toast"></div>
<script>
(() => {
  const TOKEN = ${tokenJson};
  const $ = (id) => document.getElementById(id);
  let formDirty = false;
  let toastTimer = null;

  function showToast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function setBadge(el, text, kind) {
    el.textContent = text;
    el.className = 'badge ' + kind;
  }

  async function api(path, method = 'GET', body = undefined) {
    const headers = { accept: 'application/json', 'x-cekai-local-token': TOKEN };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('请求失败 (' + res.status + ')'));
    return data;
  }

  function isValidProviderUrl(raw) {
    if (!raw || /[?#]/.test(raw)) return false;
    try {
      const parsed = new URL(raw);
      const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(parsed.hostname);
      if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
      return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
    } catch {
      return false;
    }
  }

  function renderState(data) {
    const snap = data.snapshot || {};
    const overall = snap.overall || 'unknown';
    setBadge($('overallBadge'), overall === 'ready' ? '运行就绪' : overall === 'degraded' ? '状态降级' : overall, overall === 'ready' ? 'ok' : overall === 'degraded' ? 'warn' : 'err');
    const codexState = data.codexHealth?.state;
    const eng = codexState === 'failed'
      ? 'failed'
      : (snap.runtime?.engine || codexState || data.runtime?.state || 'unknown');
    setBadge($('engineBadge'), eng === 'ready' ? '空闲待命' : eng === 'busy' ? '问答执行中' : eng, eng === 'ready' ? 'ok' : eng === 'busy' ? 'warn' : 'err');

    $('vVersion').textContent = (data.packageVersion || '-') + (snap.release?.publicSourceRevision ? ' (' + snap.release.publicSourceRevision.slice(0, 8) + ')' : '');
    $('vPid').textContent = String(data.runtime?.pid ?? '-');
    $('vHeartbeat').textContent = (snap.runtime?.heartbeat || '-') + (data.runtime?.sequence !== undefined ? '（seq ' + data.runtime.sequence + '）' : '');
    $('vCentral').textContent = (snap.release?.centralCompatibility || '-') + (snap.release?.centralDispatchReady ? ' / 可派发' : ' / 不可派发');
    $('vBinding').textContent = snap.setup?.conversationBinding || '-';
    $('vUiUrl').textContent = data.localUiUrl || location.origin;
    $('vWorkspace').textContent = data.workspacePath || '未登记';
    $('vLastError').textContent = data.runtime?.lastError || '无';

    const rec = data.recoveryTask;
    if (rec) {
      $('recoveryAlert').classList.remove('hidden');
      $('recoveryText').textContent = '当前存在未确认任务保护锁（' + rec + '），确认云端任务已结束时可一键清除恢复。';
    } else {
      $('recoveryAlert').classList.add('hidden');
    }

    const d = data.codexDefaults || {};
    const mcps = Array.isArray(d.globalMcpServers) && d.globalMcpServers.length ? d.globalMcpServers.join(', ') : '无';
    $('codexDefaultsHint').textContent =
      '本机 ~/.codex/config.toml 检测：Provider=' + (d.defaultProvider || '默认') +
      '，默认模型=' + (d.defaultModel || '未声明') +
      '，默认推理档位=' + (d.defaultReasoningEffort || '未声明') +
      '，全局 MCP=' + mcps;

    const codex = data.codex || {};
    const provider = codex.provider || { mode: 'inherit', baseUrl: '', hasApiKey: false, wireApi: 'responses' };
    savedBaseUrl = provider.baseUrl || '';
    if (provider.mode === 'custom') {
      let hostLabel = '独立连接';
      try { hostLabel = '独立连接 · ' + new URL(provider.baseUrl).host; } catch {}
      setBadge($('codexModeBadge'), hostLabel, 'warn');
    } else {
      setBadge($('codexModeBadge'), '跟随 cc-switch', 'ok');
    }
    if (!formDirty) {
      $('fProviderMode').value = provider.mode === 'custom' ? 'custom' : 'inherit';
      $('fBaseUrl').value = provider.baseUrl || '';
      $('fApiKey').value = '';
      $('fClearApiKey').checked = false;
      $('fModel').value = codex.model && codex.model !== 'inherit' ? codex.model : '';
      $('fEffort').value = codex.reasoningEffort || 'low';
      $('fIsolateMcp').checked = codex.isolateMcpServers !== false;
      updateProviderUi(provider.hasApiKey === true);
    } else {
      updateApiKeyHint(provider.hasApiKey === true);
    }

    const kb = data.knowledgeBase || {};
    $('vKbStatus').textContent = kb.configured ? ((kb.name || '已挂载') + ' · ' + (kb.status || '-')) : '未挂载';
    $('vKbPath').textContent = kb.canonicalRoot || '未配置';
    $('vKbStats').textContent = kb.configured && kb.docCount !== undefined
      ? (kb.docCount + ' 篇文档（现行 ' + (kb.activeDocCount ?? 0) + ' 篇） / ' + (kb.chunkCount ?? 0) + ' 个分块')
      : '-';
    $('vKbIndexedAt').textContent = kb.lastIndexedAt || '-';
    $('kbSyncIncBtn').disabled = !kb.configured;
    $('kbSyncFullBtn').disabled = !kb.configured;
    $('kbSearchBtn').disabled = !kb.configured;
  }

  async function refresh() {
    try {
      const data = await api('/api/local/state');
      renderState(data);
    } catch (err) {
      setBadge($('overallBadge'), '面板离线', 'err');
      showToast(err.message);
    }
  }

  let savedHasApiKey = false;
  let savedBaseUrl = '';
  function syncApiKeyMetaVisibility() {
    const isCustom = $('fProviderMode').value === 'custom';
    $('apiKeyMetaRow').classList.toggle('hidden', !isCustom && !savedHasApiKey);
    $('clearApiKeyWrap').classList.toggle('hidden', !savedHasApiKey);
  }
  function updateApiKeyHint(hasKey) {
    savedHasApiKey = Boolean(hasKey);
    $('fApiKey').placeholder = savedHasApiKey ? '已保存（留空并保持同一 Base URL 则沿用，输入新值可覆盖）' : 'sk-...';
    $('apiKeyStatusHint').textContent = savedHasApiKey ? '状态：已安全保存本机 API Key（不回显明文）' : '状态：尚未保存 API Key';
    syncApiKeyMetaVisibility();
  }
  function updateProviderUi(hasKey) {
    if (hasKey !== undefined) updateApiKeyHint(hasKey);
    else syncApiKeyMetaVisibility();
    const isCustom = $('fProviderMode').value === 'custom';
    $('customProviderBox').classList.toggle('hidden', !isCustom);
    $('testCodexBtn').classList.toggle('hidden', !isCustom);
    $('fModelLabel').textContent = isCustom ? '模型名（独立连接必填）' : '模型覆盖（留空=继承本机默认）';
    $('fModel').placeholder = isCustom ? '例如：gpt-5-mini' : 'inherit（如 gpt-5-mini）';
  }

  for (const id of ['fProviderMode', 'fBaseUrl', 'fApiKey', 'fClearApiKey', 'fModel', 'fEffort', 'fIsolateMcp']) {
    $(id).addEventListener('input', () => { formDirty = true; });
    $(id).addEventListener('change', () => {
      formDirty = true;
      if (id === 'fProviderMode') updateProviderUi();
    });
  }

  $('refreshBtn').addEventListener('click', () => { void refresh(); });

  $('testCodexBtn').addEventListener('click', async () => {
    const btn = $('testCodexBtn');
    const out = $('codexTestResult');
    btn.disabled = true;
    out.classList.remove('hidden');
    out.textContent = '正在测试连接...';
    out.style.color = 'var(--muted)';
    try {
      const res = await api('/api/local/codex-test', 'POST', {
        baseUrl: $('fBaseUrl').value.trim(),
        model: $('fModel').value.trim(),
        apiKey: $('fApiKey').value.trim(),
        clearApiKey: $('fClearApiKey').checked
      });
      if (res.ok) {
        out.style.color = 'var(--ok-fg)';
        out.textContent = '连接成功（HTTP ' + res.status + '，耗时 ' + res.latencyMs + ' ms）';
      } else {
        out.style.color = 'var(--err-fg)';
        out.textContent = '连接失败：' + (res.error || '未知错误') + (res.latencyMs !== undefined ? '（' + res.latencyMs + ' ms）' : '');
      }
    } catch (err) {
      out.style.color = 'var(--err-fg)';
      out.textContent = '校验未通过：' + err.message;
    } finally {
      btn.disabled = false;
    }
  });

  $('saveCodexBtn').addEventListener('click', async () => {
    const btn = $('saveCodexBtn');
    btn.disabled = true;
    try {
      const mode = $('fProviderMode').value === 'custom' ? 'custom' : 'inherit';
      const modelInput = $('fModel').value.trim();
      const rawBaseUrl = $('fBaseUrl').value.trim();
      const baseUrl = mode === 'inherit' && rawBaseUrl && !isValidProviderUrl(rawBaseUrl)
        ? savedBaseUrl
        : rawBaseUrl;
      const payload = {
        model: modelInput || 'inherit',
        reasoningEffort: $('fEffort').value,
        isolateMcpServers: $('fIsolateMcp').checked,
        provider: {
          mode,
          baseUrl,
          apiKey: $('fApiKey').value.trim(),
          clearApiKey: $('fClearApiKey').checked,
          wireApi: 'responses'
        }
      };
      const res = await api('/api/local/codex-config', 'POST', payload);
      formDirty = false;
      $('fApiKey').value = '';
      $('fClearApiKey').checked = false;
      if (res.restartError) {
        showToast('已保存配置，但热重启 Codex 失败：' + res.restartError);
      } else {
        showToast(res.appliedImmediately ? '已保存并立即热生效！' : '已保存，将在当前问答结束后自动生效');
      }
      await refresh();
    } catch (err) {
      showToast('保存失败：' + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  async function syncKb(mode) {
    $('kbSyncIncBtn').disabled = true;
    $('kbSyncFullBtn').disabled = true;
    try {
      const res = await api('/api/local/kb/sync', 'POST', { mode });
      showToast((mode === 'full' ? '全量重建' : '增量同步') + '完成：' + res.docCount + ' 篇 / ' + res.chunkCount + ' 段（' + res.durationMs + ' ms）');
      await refresh();
    } catch (err) {
      showToast('同步失败：' + err.message);
    } finally {
      $('kbSyncIncBtn').disabled = false;
      $('kbSyncFullBtn').disabled = false;
    }
  }
  $('kbSyncIncBtn').addEventListener('click', () => { void syncKb('incremental'); });
  $('kbSyncFullBtn').addEventListener('click', () => { void syncKb('full'); });

  async function searchKb() {
    const query = $('kbQuery').value.trim();
    if (!query) { showToast('请输入检索关键词'); return; }
    $('kbSearchBtn').disabled = true;
    try {
      const res = await api('/api/local/kb/search', 'POST', { query, limit: 6 });
      const list = $('kbHits');
      list.textContent = '';
      if (!res.hits || res.hits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'hint';
        empty.textContent = '未命中相关片段。';
        list.appendChild(empty);
        return;
      }
      for (const hit of res.hits) {
        const docPath = hit.docPath || hit.relativePath || '';
        const headingPath = hit.headingPath || hit.heading || '';
        const box = document.createElement('div');
        box.className = 'hit';
        const head = document.createElement('div');
        head.className = 'hit-head';
        head.textContent = hit.title || docPath || '未命名文档';
        if (hit.status) {
          const tag = document.createElement('span');
          tag.className = 'tag';
          tag.textContent = hit.status;
          head.appendChild(tag);
        }
        const meta = document.createElement('div');
        meta.className = 'hit-path';
        meta.textContent = docPath + (headingPath ? ' · ' + headingPath : '');
        const snip = document.createElement('div');
        snip.className = 'hit-snippet';
        snip.textContent = hit.snippet || '';
        box.appendChild(head);
        box.appendChild(meta);
        box.appendChild(snip);
        list.appendChild(box);
      }
    } catch (err) {
      showToast('检索失败：' + err.message);
    } finally {
      $('kbSearchBtn').disabled = false;
    }
  }
  $('kbSearchBtn').addEventListener('click', () => { void searchKb(); });
  $('kbQuery').addEventListener('keydown', (e) => { if (e.key === 'Enter') void searchKb(); });

  $('clearRecoveryBtn').addEventListener('click', async () => {
    try {
      await api('/api/local/recovery/clear', 'POST', {});
      showToast('已清除恢复锁，Link 已恢复正常接单');
      await refresh();
    } catch (err) {
      showToast('清除失败：' + err.message);
    }
  });

  void refresh();
  setInterval(() => {
    if (!document.hidden && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'SELECT') {
      void refresh();
    }
  }, 5000);
})();
</script>
</body>
</html>`;
}
