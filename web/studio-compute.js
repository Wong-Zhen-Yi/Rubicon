// Rubicon Compute & Link — Tailscale peer linking + Computer Link (`cl`) job offloading workspace.
import { api, bytes, fill, h, icon, toast } from './lib.js';
import { createThreeColumnLayout } from './columns.js';
import { createLiveJobsBoard, startLiveJobs } from './live-jobs.js';

export async function computeLinkView() {
  startLiveJobs();
  const topBar = h('div.st3-toolbar');
  const liveBoard = createLiveJobsBoard({ title: 'Live Build Jobs', showHeaderLink: true, headerLinkLabel: 'Open Live Stage' });
  const liveWrap = h('div.stc-live-span', liveBoard.el);
  const centerCol = h('div.stc-center');
  const cols = createThreeColumnLayout({
    storagePrefix: 'studioCompute',
    className: 'stc-grid',
    left: { title: 'Tailscale & Peers', iconName: 'link', className: 'stc-left' },
    center: centerCol,
    right: { title: 'Workers & History', iconName: 'server', className: 'stc-right' },
  });
  const leftBody = cols.left.body;
  const rightBody = cols.right.body;
  const root = h('section.studio-page.stc-root', topBar, cols.el);

  const state = {
    status: null,
    discovered: null,
    scanning: false,
    probingId: null,
    runningJob: false,
    manual: {
      name: '',
      host: '',
      clDevice: '',
      sshUser: '',
      rubiconPort: 8420,
      pairingCode: '',
      transport: 'auto',
      via: 'auto',
    },
    quickJob: {
      kind: 'studio3d_pipe',
      peerId: '',
      pipe: 'sculpture = torus(0.42, 0.14) | rot(55, 0, 20) | mat("brass", roughness=0.22)\ncamera((1.4, -1.6, 1.0), (0, 0, 0), fov=36)\nrender(size=(800, 600), spp=32, tonemap="agx")',
      command: 'uname -a && uptime',
      format: 'png',
    },
  };

  async function refresh() {
    state.status = await api('/api/compute/status');
    const peers = state.status.peers ?? [];
    if (!peers.some((p) => p.id === state.quickJob.peerId)) {
      state.quickJob.peerId = state.status.defaultOffloadPeerId || peers[0]?.id || '';
    }
    render();
  }

  async function scanPeers() {
    if (state.scanning) return;
    state.scanning = true;
    render();
    try {
      state.discovered = await api('/api/compute/discover?probe=1');
      toast(`Found ${state.discovered.peers.length} Tailscale / Computer Link peer(s)`);
    } catch (err) {
      toast(err.message || 'Discovery failed', 'error');
    } finally {
      state.scanning = false;
      render();
    }
  }

  async function toggleTailnetTrust(enabled) {
    try {
      await api('/api/compute/settings', { method: 'PUT', body: { trustTailnet: enabled } });
      await refresh();
      toast(enabled ? 'Same-Tailscale automatic linking enabled' : 'Same-Tailscale automatic linking disabled');
    } catch (err) {
      toast(err.message || 'Could not update Tailscale linking', 'error');
    }
  }

  async function linkDiscoveredPeer(p) {
    try {
      await api('/api/compute/peers', {
        method: 'POST',
        body: {
          name: p.name,
          host: p.tailscaleIp || p.name,
          tailscaleIp: p.tailscaleIp,
          clDevice: p.name,
          rubiconPort: p.rubiconPort || 8420,
          transport: p.rubiconReachable ? 'auto' : 'computer-link',
          via: 'auto',
        },
      });
      await refresh();
      toast(`Linked "${p.name}"`);
    } catch (err) {
      toast(err.message || 'Could not link peer', 'error');
    }
  }

  async function probePeer(id) {
    state.probingId = id;
    render();
    try {
      await api(`/api/compute/peers/${encodeURIComponent(id)}/probe`, { method: 'POST' });
      await refresh();
      toast('Updated peer capabilities');
    } catch (err) {
      toast(err.message || 'Probe failed', 'error');
    } finally {
      state.probingId = null;
      render();
    }
  }

  async function unlinkPeer(id, name) {
    try {
      await api(`/api/compute/peers/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await refresh();
      toast(`Unlinked "${name}"`);
    } catch (err) {
      toast(err.message || 'Could not unlink', 'error');
    }
  }

  async function setDefaultPeer(id) {
    try {
      await api('/api/compute/settings', { method: 'PUT', body: { defaultOffloadPeerId: id } });
      await refresh();
      toast('Updated default offload worker');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  async function submitManualLink(e) {
    e.preventDefault();
    const m = state.manual;
    if (!m.host.trim()) return toast('Enter a Tailscale IP or device name', 'error');
    try {
      await api('/api/compute/peers', {
        method: 'POST',
        body: {
          name: m.name.trim() || m.host.trim(),
          host: m.host.trim(),
          clDevice: m.clDevice.trim() || m.name.trim() || m.host.trim(),
          sshUser: m.sshUser.trim() || undefined,
          rubiconPort: Number(m.rubiconPort) || 8420,
          pairingCode: m.pairingCode.trim() || undefined,
          transport: m.transport,
          via: m.via,
        },
      });
      state.manual.name = '';
      state.manual.host = '';
      state.manual.clDevice = '';
      state.manual.pairingCode = '';
      await refresh();
      toast('Linked computer');
    } catch (err) {
      toast(err.message || 'Could not link computer', 'error');
    }
  }

  async function runQuickOffload() {
    const q = state.quickJob;
    if (state.runningJob) return;
    const peerId = q.peerId || state.status?.defaultOffloadPeerId;
    if (!peerId) return toast('Link a computer first before offloading a job', 'error');
    state.runningJob = true;
    render();
    try {
      const body = q.kind === 'command'
        ? { peerId, kind: 'command', command: q.command }
        : { peerId, kind: 'studio3d_pipe', pipe: q.pipe, format: q.format, width: 800, height: 600, spp: 24 };
      const res = await api('/api/compute/jobs', { method: 'POST', body });
      await refresh();
      if (res.job?.status === 'done') toast(res.job.summary || 'Offloaded job finished');
      else toast(res.job?.error || 'Offload job failed', 'error');
    } catch (err) {
      toast(err.message || 'Offload failed', 'error');
    } finally {
      state.runningJob = false;
      render();
    }
  }

  function render() {
    const s = state.status;
    fill(topBar,
      h('div.st3-group',
        h('span.st3-title', icon('link'), 'Compute & Tailscale Link'),
        s?.tailscaleAvailable ? h('span.st3-badge.ok', `Tailscale: ${s.selfTailscaleIps?.join(', ') || 'Installed'}`) : h('span.st3-badge.warn', 'Tailscale CLI not found'),
        s?.computerLinkAvailable ? h('span.st3-badge.ok', 'Computer Link (cl) Ready') : h('span.st3-badge.warn', 'Computer Link (cl) not found'),
      ),
      h('div.st3-group',
        h('button.btn.primary', { type: 'button', disabled: state.scanning, onclick: scanPeers }, state.scanning ? 'Scanning Tailnet…' : 'Scan Tailscale & Computer Link Peers'),
      ),
    );

    if (!s) {
      fill(centerCol, h('p.muted', 'Loading compute status…'));
      return;
    }

    // Card 1: Same-Tailscale Linking + Peer Discovery
    const discPeers = state.discovered?.peers ?? [];
    const linkedHosts = new Set((s.peers ?? []).flatMap((p) => [p.host.toLowerCase(), (p.tailscaleIp || '').toLowerCase(), p.name.toLowerCase()]));

    const tailscaleCard = h('div.stc-card',
      h('div.st3-panel-head', 'Same-Tailscale Network Linking'),
      h('p.muted.small', 'Link computers on your same Tailscale account so they can connect without manual pairing codes and accept offloaded 3D / Photo / Computer Link jobs. Locked folders and host-only controls remain strictly protected.'),
      h('label.st3-check',
        h('input', {
          type: 'checkbox',
          checked: Boolean(s.trustTailnet),
          disabled: Boolean(s.trustTailnetEnv),
          onchange: (e) => toggleTailnetTrust(e.target.checked),
        }),
        s.trustTailnetEnv
          ? 'Auto-link devices on same Tailscale network (forced on via RUBICON_TRUST_TAILNET=1)'
          : 'Auto-link devices on same Tailscale network (zero-config household access & peer offload)',
      ),
      h('div.st3-section',
        h('div.st3-section-label', `Discovered Tailscale Peers (${discPeers.length})`),
        discPeers.length
          ? h('div.stc-list', discPeers.map((p) => {
              const already = linkedHosts.has((p.tailscaleIp || '').toLowerCase()) || linkedHosts.has(p.name.toLowerCase());
              return h('div.stc-peer-row',
                h('div.stc-peer-info',
                  h('strong', p.name),
                  h('span.muted.small', [p.tailscaleIp, p.os].filter(Boolean).join(' · ')),
                  h('div.stc-badges',
                    h('span.st3-badge.' + (p.online ? 'ok' : 'warn'), p.online ? 'Online' : 'Offline'),
                    p.clHosting ? h('span.st3-badge.ok', 'Computer Link') : null,
                    p.rubiconReachable ? h('span.st3-badge.ok', `Rubicon :${p.rubiconPort || 8420}`) : null,
                  ),
                ),
                h('button.btn' + (already ? '' : '.primary'), {
                  type: 'button',
                  onclick: () => linkDiscoveredPeer(p),
                }, already ? 'Re-link' : 'Link Peer'),
              );
            }))
          : h('p.muted.small', state.discovered ? 'No peers found on this Tailscale network.' : 'Click "Scan Tailscale & Computer Link Peers" to discover your other computers.'),
      ),
      h('form.st3-section', { onsubmit: submitManualLink },
        h('div.st3-section-label', 'Link a Computer Manually'),
        h('div.st3-grid2',
          h('input.st3-text', { placeholder: 'Name (e.g. Desktop-GPU)', value: state.manual.name, oninput: (e) => { state.manual.name = e.target.value; } }),
          h('input.st3-text', { placeholder: 'Tailscale IP or hostname', value: state.manual.host, oninput: (e) => { state.manual.host = e.target.value; } }),
          h('input.st3-text', { placeholder: 'Computer Link device (optional)', value: state.manual.clDevice, oninput: (e) => { state.manual.clDevice = e.target.value; } }),
          h('input.st3-text', { placeholder: 'SSH user (optional)', value: state.manual.sshUser, oninput: (e) => { state.manual.sshUser = e.target.value; } }),
          h('input.st3-num', { type: 'number', placeholder: 'Rubicon Port (8420)', value: String(state.manual.rubiconPort), oninput: (e) => { state.manual.rubiconPort = Number(e.target.value) || 8420; } }),
          h('input.st3-text', { placeholder: 'Rubicon Pairing Code (optional)', value: state.manual.pairingCode, oninput: (e) => { state.manual.pairingCode = e.target.value; } }),
          h('select.st3-select', { onchange: (e) => { state.manual.transport = e.target.value; } },
            h('option', { value: 'auto', selected: state.manual.transport === 'auto' }, 'Transport: Auto'),
            h('option', { value: 'computer-link', selected: state.manual.transport === 'computer-link' }, 'Computer Link (cl)'),
            h('option', { value: 'rubicon-http', selected: state.manual.transport === 'rubicon-http' }, 'Tailscale Rubicon HTTP'),
          ),
          h('select.st3-select', { onchange: (e) => { state.manual.via = e.target.value; } },
            h('option', { value: 'auto', selected: state.manual.via === 'auto' }, 'Route: Auto (LAN → Tailscale)'),
            h('option', { value: 'tailscale', selected: state.manual.via === 'tailscale' }, 'Route: Tailscale only'),
            h('option', { value: 'lan', selected: state.manual.via === 'lan' }, 'Route: LAN only'),
          ),
        ),
        h('button.btn.primary', { type: 'submit', style: { marginTop: '6px' } }, 'Link Computer'),
      ),
    );

    // Card 2: Linked Computers + Recent Jobs (Right Column) & Offload Runner (Middle Column)
    const linkedPeers = s.peers ?? [];
    const jobs = s.jobs ?? [];

    const offloadRunnerCard = h('div.stc-card',
      h('div.st3-panel-head', 'Run Offload Job'),
      h('div.st3-grid2',
        h('select.st3-select', {
          onchange: (e) => { state.quickJob.peerId = e.target.value; },
        },
          ...linkedPeers.map((p) => h('option', { value: p.id, selected: p.id === (state.quickJob.peerId || s.defaultOffloadPeerId) }, p.name)),
          !linkedPeers.length ? h('option', { value: '' }, 'No linked peer') : null,
        ),
        h('select.st3-select', {
          onchange: (e) => { state.quickJob.kind = e.target.value; render(); },
        },
          h('option', { value: 'studio3d_pipe', selected: state.quickJob.kind === 'studio3d_pipe' }, '3D Bob-Pipe Render / Build'),
          h('option', { value: 'command', selected: state.quickJob.kind === 'command' }, 'Computer Link Command (cl run)'),
        ),
      ),
      state.quickJob.kind === 'studio3d_pipe'
        ? h('textarea.st3-pipe-code', {
            oninput: (e) => { state.quickJob.pipe = e.target.value; },
          }, state.quickJob.pipe)
        : h('input.st3-text', {
            value: state.quickJob.command,
            placeholder: 'Remote shell command to run via Computer Link…',
            oninput: (e) => { state.quickJob.command = e.target.value; },
          }),
      h('div.st3-row-actions',
        state.quickJob.kind === 'studio3d_pipe'
          ? h('select.st3-select', { onchange: (e) => { state.quickJob.format = e.target.value; } },
              ...['png', 'gif', 'glb', 'stl'].map((f) => h('option', { value: f, selected: state.quickJob.format === f }, `Output: .${f}`)),
            )
          : null,
        h('button.btn.primary', {
          type: 'button',
          disabled: state.runningJob || !linkedPeers.length,
          onclick: runQuickOffload,
        }, state.runningJob ? 'Offloading…' : 'Offload Now'),
      ),
    );

    const linkedCard = h('div.stc-card',
      h('div.st3-panel-head', `Linked Computers (${linkedPeers.length})`),
      linkedPeers.length
        ? h('div.stc-list', linkedPeers.map((p) => {
            const isDef = s.defaultOffloadPeerId === p.id;
            const c = p.capabilities;
            return h('div.stc-peer-row',
              h('div.stc-peer-info',
                h('strong', p.name, isDef ? h('span.st3-tag', { style: { marginLeft: '6px' } }, 'Default') : null),
                h('span.muted.small', `${p.host} · ${p.transport} (${p.via})`),
                c ? h('div.stc-badges',
                  c.rubicon ? h('span.st3-badge.ok', 'Rubicon HTTP') : null,
                  c.computerLink ? h('span.st3-badge.ok', 'Computer Link') : null,
                  c.bob ? h('span.st3-badge.ok', 'Bob') : null,
                  c.blender ? h('span.st3-badge.ok', 'Blender') : null,
                  c.ffmpeg ? h('span.st3-badge.ok', 'FFmpeg') : null,
                ) : null,
              ),
              h('div.st3-row-actions',
                h('button.btn.small', { type: 'button', disabled: state.probingId === p.id, onclick: () => probePeer(p.id) }, state.probingId === p.id ? 'Probing…' : 'Probe'),
                !isDef ? h('button.btn.small', { type: 'button', onclick: () => setDefaultPeer(p.id) }, 'Set Default') : null,
                h('button.btn.small', { type: 'button', onclick: () => unlinkPeer(p.id, p.name) }, 'Unlink'),
              ),
            );
          }))
        : h('p.muted.small', 'No linked computers yet. Link a Tailscale peer on the left to offload 3D renders, photo edits, and commands.'),

      h('div.st3-section',
        h('div.st3-section-label', `Recent Offload Jobs (${jobs.length})`),
        jobs.length
          ? h('div.stc-list', jobs.slice(0, 8).map((j) => h('div.stc-job-card',
              h('div.st3-mod-head',
                h('strong', `${j.kind} → ${j.peerName}`),
                h('span.st3-badge.' + (j.status === 'done' ? 'ok' : j.status === 'failed' ? 'err' : 'warn'), `${j.status}${j.elapsedMs ? ` · ${j.elapsedMs} ms` : ''}`),
              ),
              j.error ? h('p.error-text.small', j.error) : null,
              j.log?.length ? h('pre.stc-log', j.log.slice(-4).join('\n')) : null,
              j.outputs?.length ? h('div.stc-outputs', j.outputs.map((o) =>
                o.mimeType.startsWith('image/') && o.url
                  ? h('a', { href: o.url, target: '_blank', rel: 'noopener' }, h('img.stc-thumb', { src: o.url, alt: o.name }))
                  : h('a.btn.small', { href: o.url, download: o.name }, icon('download'), `${o.name} (${bytes(o.bytes)})`),
              )) : null,
            )))
          : h('p.muted.small', 'No offload jobs run in this session yet.'),
      ),
    );

    fill(leftBody, tailscaleCard);
    fill(centerCol, liveWrap, offloadRunnerCard);
    fill(rightBody, linkedCard);
  }

  await refresh();

  return {
    el: root,
    title: 'Compute & Link',
    cleanup() {
      liveBoard.destroy();
    },
  };
}
