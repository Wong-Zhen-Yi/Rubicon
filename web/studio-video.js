// Rubicon Video Studio — embeds OpenCutStudio inside Rubicon with lazy on-demand startup,
// one-click MCP assistant config copy, and direct "Send from Library" video import.
import { api, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';

export async function videoStudioView(ctx) {
  const itemIdParam = Number(ctx?.query?.get('itemId') || 0);
  const topBar = h('div.st3-toolbar');
  const stage = h('div.stv-stage');
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioVideo',
    className: 'stv-body',
    left: { title: 'Engine & Session', iconName: 'scissors', className: 'stv-left' },
    center: stage,
    right: { title: 'Assistant & Tools', iconName: 'gear', className: 'stv-right' },
  });
  const leftPanel = cols.left.body;
  const rightPanel = cols.right.body;
  const root = h('section.studio-page.stv-root', topBar, cols.el);

  let status = null;
  let busy = false;
  let importedItemId = null;

  async function refresh({ autoStart = false } = {}) {
    try {
      status = await api('/api/studio/video/status');
      render();
      if (autoStart && status.installed && status.built && !status.running) {
        await startEngine();
      } else if (status.running && itemIdParam > 0 && importedItemId !== itemIdParam) {
        await importLibraryItem(itemIdParam);
      }
    } catch (err) {
      toast(err.message || 'Could not check Video Studio status', 'error');
    }
  }

  async function startEngine() {
    if (busy) return;
    busy = true;
    render();
    try {
      status = await api('/api/studio/video/start', { method: 'POST' });
      if (status.error) toast(status.error, 'error');
      else toast('Video Studio (OpenCutStudio) is ready');
      render();
      if (status.running && itemIdParam > 0 && importedItemId !== itemIdParam) {
        await importLibraryItem(itemIdParam);
      }
    } catch (err) {
      toast(err.message || 'Could not start Video Studio', 'error');
    } finally {
      busy = false;
      render();
    }
  }

  async function stopEngine() {
    if (busy) return;
    busy = true;
    render();
    try {
      status = await api('/api/studio/video/stop', { method: 'POST' });
      toast('Video Studio stopped');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      busy = false;
      render();
    }
  }

  async function importLibraryItem(itemId) {
    importedItemId = itemId;
    toast('Sending video from Rubicon library to Video Studio…');
    try {
      await api('/api/studio/video/import-item', { method: 'POST', body: { itemId } });
      toast('Video imported into OpenCutStudio media library');
    } catch (err) {
      toast(err.message || 'Could not import video', 'error');
    }
  }

  async function copyMcpConfig() {
    if (!status?.mcpUrl || !status?.mcpToken) return;
    const cfg = JSON.stringify({
      mcpServers: {
        'rubicon-video': {
          url: status.mcpUrl,
          headers: { Authorization: `Bearer ${status.mcpToken}` },
        },
      },
    }, null, 2);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(cfg);
      } else {
        const ta = document.createElement('textarea');
        ta.value = cfg;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      toast('Copied Video Studio MCP config');
    } catch {
      toast('Could not copy MCP config to clipboard', 'error');
    }
  }

  function render() {
    const s = status;
    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('scissors'), 'Video Studio · OpenCutStudio'),
        s?.running ? h('span.st3-badge.ok', `Running on 127.0.0.1:${s.port}`) : null,
      ),
      h('div.st3-group',
        s?.running && s?.mcpUrl
          ? h('button.btn', { type: 'button', onclick: copyMcpConfig }, 'Copy MCP Config')
          : null,
        s?.running && s?.url
          ? h('a.btn', { href: s.url, target: '_blank', rel: 'noopener' }, 'Open in New Tab')
          : null,
        s?.running
          ? h('button.btn', { type: 'button', disabled: busy, onclick: stopEngine }, 'Stop Engine')
          : h('button.btn.primary', { type: 'button', disabled: busy || !s?.installed || !s?.built, onclick: startEngine }, busy ? 'Starting…' : 'Start Video Studio'),
      ),
    );

    fill(leftPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'Engine Status'),
        h('div.st3-readonly',
          h('strong', { style: { display: 'block' } }, s?.running ? 'Running' : busy ? 'Starting…' : s?.installed && s?.built ? 'Stopped (On Demand)' : s ? 'Not Built' : 'Checking…'),
          h('span.muted.small', s?.running ? `127.0.0.1:${s.port}` : 'Uses zero RAM while idle'),
        ),
        s?.error ? h('p.error-text.small', { style: { margin: '0' } }, s.error) : null,
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Controls'),
        s?.running
          ? h('button.btn.small', { type: 'button', disabled: busy, onclick: stopEngine }, 'Stop Engine')
          : h('button.btn.small.primary', { type: 'button', disabled: busy || !s?.installed || !s?.built, onclick: startEngine }, busy ? 'Starting…' : 'Start Engine'),
        h('button.btn.small', { type: 'button', disabled: busy, onclick: () => refresh({ autoStart: false }) }, icon('refresh'), 'Refresh Status'),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Workflow'),
        h('p.muted.small', { style: { margin: '0' } }, 'Open any movie or episode page and choose Send to Video Studio to import directly into your timeline.'),
        h('p.muted.small', { style: { margin: '0' } }, 'Compress left and right panels (Alt+[ / Alt+]) for full-width timeline editing.'),
      ),
    );

    fill(rightPanel,
      h('div.st3-section', { style: { paddingTop: '0', borderTop: '0' } },
        h('div.st3-section-label', 'MCP Assistant'),
        h('p.muted.small', { style: { margin: '0' } },
          s?.running && s?.mcpUrl
            ? 'Connect an AI assistant directly to this OpenCutStudio session via MCP.'
            : 'Start Video Studio to enable the local MCP endpoint.',
        ),
        h('button.btn.small', {
          type: 'button',
          disabled: !(s?.running && s?.mcpUrl),
          onclick: copyMcpConfig,
        }, icon('copy'), 'Copy MCP JSON'),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'External Window'),
        s?.running && s?.url
          ? h('a.btn.small', { href: s.url, target: '_blank', rel: 'noopener' }, icon('expand'), 'Open Editor in New Tab')
          : h('span.muted.small', 'Available once the engine is running.'),
      ),
      h('div.st3-section',
        h('div.st3-section-label', 'Capabilities'),
        h('div.stc-badges',
          h('span.st3-badge', 'Multi-track Timeline'),
          h('span.st3-badge', 'NVENC / FFmpeg'),
          h('span.st3-badge', 'Audio Leveling'),
          h('span.st3-badge', 'MCP Bridge'),
        ),
      ),
    );

    if (!s) {
      fill(stage, h('div.stp-dropzone', h('p.muted', 'Checking Video Studio status…')));
      return;
    }

    if (s.running && s.url) {
      fill(stage, h('iframe.stv-frame', {
        src: s.url,
        title: 'OpenCutStudio Video Editor',
        allow: 'fullscreen; microphone; camera; display-capture; clipboard-read; clipboard-write',
      }));
      return;
    }

    if (!s.installed || !s.built) {
      fill(stage,
        h('div.stp-dropzone',
          icon('scissors'),
          h('h2', 'Build OpenCutStudio once to enable Video Studio'),
          h('p.muted', 'OpenCutStudio is bundled inside studio/video/ with full timeline editing, GPU NVENC export, audio leveling, and MCP support.'),
          h('pre.stv-code', 'cd studio/video && npm ci && npm run build'),
          h('button.btn.primary', { type: 'button', onclick: () => refresh({ autoStart: true }) }, 'Re-check & Launch'),
        ),
      );
      return;
    }

    fill(stage,
      h('div.stp-dropzone',
        icon('scissors'),
        h('h2', busy ? 'Starting OpenCutStudio…' : 'Video Studio is ready'),
        s.error ? h('p.error-text', s.error) : h('p.muted', 'Launches on demand so it uses zero memory when idle.'),
        !busy ? h('button.btn.primary', { type: 'button', onclick: startEngine }, 'Launch Video Studio') : null,
      ),
    );
  }

  render();

  return {
    el: root,
    title: 'Video Studio',
    onShown() {
      void refresh({ autoStart: true });
    },
    cleanup() {},
  };
}
