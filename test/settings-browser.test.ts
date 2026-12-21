// Browser verification for the redesigned Settings UI on desktop and mobile viewports (synthetic scratch data only).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { startServer } from '../src/main.ts';
import { chrome, openChrome, PRELUDE } from './chrome.ts';

test('Settings UI: search, visual appearance pickers, subtitle live preview, save/discard bar and mobile layout', { skip: !chrome && 'needs Chrome' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rubicon-settings-ui-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = await startServer({ dataDir: path.join(root, 'data'), port: 0, host: '127.0.0.1', quiet: true });
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.port}`;

  // Desktop viewport: exercise search, every tab, appearance pickers, subtitle preview, and dirty save/discard bar.
  const desktop = await openChrome(`${base}/#/settings/devices`, '1280,820', path.join(root, 'profile-desktop'));
  try {
    const out = await desktop.run(`${PRELUDE}
      location.hash = '#/settings/devices';
      await wait(() => document.querySelector('.settings-shell .s-nav-item[aria-current="page"]')?.dataset.tab === 'devices', 'devices tab');

      // Toggle switch on Devices saves immediately to localStorage.
      const switches = [...document.querySelectorAll('.s-switch-input')];
      if (switches.length < 2) throw new Error('Expected device toggle switches');
      switches[0].click();
      const autoplayAfter = JSON.parse(localStorage.getItem('rubicon.autoplay'));

      // Instant Settings Search jumps directly to Appearance.
      const search = document.querySelector('.s-search input');
      search.value = 'oled';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      const hit = await wait(() => document.querySelector('.s-search-hit'), 'search result');
      hit.click();
      await wait(() => location.hash === '#/settings/appearance' && document.querySelector('.s-theme-grid'), 'appearance tab from search');

      // Visual Theme, Accent and Layout cards update documentElement datasets immediately.
      const oledBtn = [...document.querySelectorAll('.s-theme-card')].find((b) => b.textContent.includes('OLED black'));
      oledBtn.click();
      const mintBtn = [...document.querySelectorAll('.s-accent-pill')].find((b) => b.textContent.includes('Mint'));
      mintBtn.click();
      const compactBtn = [...document.querySelectorAll('.s-density-card')].find((b) => b.textContent.includes('Compact'));
      compactBtn.click();
      const themeState = {
        theme: document.documentElement.dataset.theme,
        accent: document.documentElement.dataset.accent,
        density: document.documentElement.dataset.density,
      };

      // Reset appearance returns defaults.
      [...document.querySelectorAll('.s-head-actions button')].find((b) => b.textContent.includes('Reset')).click();
      const resetTheme = document.documentElement.dataset.theme;

      // Subtitles & captions: live preview updates font size as slider moves.
      location.hash = '#/settings/captions';
      await wait(() => document.querySelector('.s-sub-sample'), 'subtitle live preview');
      const sizeSlider = document.querySelector('input[type="range"][aria-label="Size"]');
      const beforeSize = document.querySelector('.s-sub-sample').style.fontSize;
      sizeSlider.value = '150';
      sizeSlider.dispatchEvent(new Event('input', { bubbles: true }));
      const afterSize = document.querySelector('.s-sub-sample').style.fontSize;

      // Playback & quality: changing stepper reveals sticky save bar; Discard hides it; Save persists it.
      location.hash = '#/settings/playback';
      await wait(() => document.querySelector('.s-stepper'), 'playback stepper');
      const saveBar = document.querySelector('.s-savebar');
      const initiallyHidden = saveBar.hidden;
      const incBtn = document.querySelector('button[aria-label^="Increase"]');
      incBtn.click();
      const dirtyVisible = !saveBar.hidden;
      const discardBtn = [...saveBar.querySelectorAll('button')].find((b) => b.textContent === 'Discard');
      discardBtn.click();
      const hiddenAfterDiscard = saveBar.hidden;

      // Server & updates: preset pill updates interval and persists on Save.
      location.hash = '#/settings/server';
      await wait(() => document.querySelector('.s-health-grid'), 'server health grid');
      const sixHours = [...document.querySelectorAll('.s-preset-pill')].find((b) => b.textContent === '6 hours');
      sixHours.click();
      const serverBar = document.querySelector('.s-savebar');
      const serverDirty = !serverBar.hidden;
      serverBar.querySelector('button[type="submit"]').click();
      await wait(() => serverBar.hidden, 'savebar hidden after save');
      const savedConfig = (await (await fetch('/api/settings')).json()).config;

      // Libraries dialog uses visual 4-card type picker.
      location.hash = '#/settings/libraries';
      await wait(() => document.querySelector('.empty button'), 'add library button');
      document.querySelector('.empty button').click();
      const typeCards = await wait(() => {
        const c = document.querySelectorAll('dialog[open] .s-type-card');
        return c.length === 4 && c.length;
      }, '4 library type cards');
      document.querySelector('dialog[open] button.ghost').click();

      return {
        autoplayAfter,
        themeState,
        resetTheme,
        beforeSize,
        afterSize,
        initiallyHidden,
        dirtyVisible,
        hiddenAfterDiscard,
        serverDirty,
        savedInterval: savedConfig.scanIntervalMinutes,
        typeCards,
        noOverflowDesktop: document.documentElement.scrollWidth <= innerWidth,
      };
    `);

    assert.equal(out.autoplayAfter, false);
    assert.deepEqual(out.themeState, { theme: 'OLED black', accent: 'Mint', density: 'Compact' });
    assert.equal(out.resetTheme, 'Dark');
    assert.notEqual(out.beforeSize, out.afterSize);
    assert.equal(out.initiallyHidden, true);
    assert.equal(out.dirtyVisible, true);
    assert.equal(out.hiddenAfterDiscard, true);
    assert.equal(out.serverDirty, true);
    assert.equal(out.savedInterval, 360);
    assert.equal(out.typeCards, 4);
    assert.equal(out.noOverflowDesktop, true);
  } finally {
    await desktop.close();
  }

  // Narrow mobile viewport (320px): all 9 tabs render cleanly with zero horizontal page overflow.
  const phone = await openChrome(`${base}/#/settings/devices`, '320,740', path.join(root, 'profile-phone'));
  try {
    const out = await phone.run(`${PRELUDE}
      const tabs = ['devices', 'appearance', 'locks', 'libraries', 'drives', 'playback', 'captions', 'language', 'server'];
      const overflows = [];
      for (const tab of tabs) {
        location.hash = '#/settings/' + tab;
        await wait(() => document.querySelector('.s-mobile-tab[aria-current="page"]')?.getAttribute('href') === '#/settings/' + tab, 'mobile tab ' + tab);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        if (document.documentElement.scrollWidth > innerWidth) {
          overflows.push({ tab, scrollWidth: document.documentElement.scrollWidth, innerWidth });
        }
      }
      const mobileTabsVisible = getComputedStyle(document.querySelector('.s-mobile-tabs')).display !== 'none';
      const desktopAsideHidden = getComputedStyle(document.querySelector('.settings-aside')).display === 'none';
      return { overflows, mobileTabsVisible, desktopAsideHidden };
    `);

    assert.deepEqual(out.overflows, [], 'no settings tab should overflow horizontally at 320px');
    assert.equal(out.mobileTabsVisible, true);
    assert.equal(out.desktopAsideHidden, true);
  } finally {
    await phone.close();
  }
});
