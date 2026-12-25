import { test, expect, _electron, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';

test('desktop keeps backend requests local and blocks external requests and links', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'opencutstudio-offline-'));
  let desktop: ElectronApplication | undefined;
  let requests = 0;
  const sentinel = createServer((_request, response) => {
    requests++;
    response.end('unexpected request');
  });
  try {
    await new Promise<void>((resolve) => sentinel.listen(0, '127.0.0.1', resolve));
    const address = sentinel.address();
    if (!address || typeof address === 'string') throw Error('Expected a local server port.');
    const outside = `http://127.0.0.1:${address.port}/outside-editor`;
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE'
      )
    );
    desktop = await _electron.launch({
      args: process.env.ELECTRON_TEST_EXECUTABLE ? [] : [path.resolve('.')],
      executablePath: process.env.ELECTRON_TEST_EXECUTABLE,
      cwd: directory,
      env: {
        ...env,
        PORT: '0',
        VIDEO_EDITOR_NO_DEMO: '1',
        VIDEO_EDITOR_DATA_DIR: path.join(directory, 'data'),
        VIDEO_EDITOR_USER_DATA_DIR: path.join(directory, 'profile'),
      },
    });
    const page = await desktop.firstWindow();
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/$/, { timeout: 30000 });
    await expect(page.getByRole('heading', { name: 'Your videos', exact: true })).toBeVisible({
      timeout: 15000,
    });
    const origin = new URL(page.url()).origin;
    const results = await desktop.evaluate(
      async ({ session }, urls) => {
        const local = await session.defaultSession.fetch(urls.origin + '/api/state');
        const blocked = [];
        for (const url of [urls.outside, 'https://fonts.googleapis.com/css2?family=DM+Sans']) {
          try {
            await session.defaultSession.fetch(url);
            blocked.push('unexpected success');
          } catch (error) {
            blocked.push(String(error));
          }
        }
        return { local: local.status, blocked };
      },
      { origin, outside }
    );
    expect(results.local).toBe(200);
    expect(results.blocked).toHaveLength(2);
    for (const error of results.blocked) expect(error).toContain('ERR_BLOCKED_BY_CLIENT');
    expect(requests).toBe(0);

    await desktop.evaluate(({ shell }) => {
      const probe = globalThis as typeof globalThis & { outsideEditorBrowserCalls: number };
      probe.outsideEditorBrowserCalls = 0;
      shell.openExternal = async () => {
        probe.outsideEditorBrowserCalls++;
      };
    });
    await page.evaluate((url) => {
      window.open(url);
      const link = document.createElement('a');
      link.href = url;
      link.textContent = 'External navigation probe';
      link.style.cssText =
        'position:fixed;top:0;left:0;z-index:2147483647;background:white;color:black';
      document.body.appendChild(link);
    }, outside);
    await page
      .getByRole('link', { name: 'External navigation probe' })
      .click({ noWaitAfter: true });
    expect(new URL(page.url()).origin).toBe(origin);
    expect(
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
    ).toBe(1);
    expect(
      await desktop.evaluate(
        () =>
          (globalThis as typeof globalThis & { outsideEditorBrowserCalls: number })
            .outsideEditorBrowserCalls
      )
    ).toBe(0);
    expect(await page.evaluate(async () => (await fetch('/api/state')).status)).toBe(200);
    expect(requests).toBe(0);
    const resources = await page.evaluate(() =>
      performance.getEntriesByType('resource').map((entry) => entry.name)
    );
    expect(
      resources.filter((url) => /^https?:/.test(url)).every((url) => new URL(url).origin === origin)
    ).toBe(true);
  } finally {
    await desktop?.close();
    await new Promise<void>((resolve, reject) =>
      sentinel.close((error) => (error ? reject(error) : resolve()))
    );
    if (
      path.dirname(directory) === os.tmpdir() &&
      path.basename(directory).startsWith('opencutstudio-offline-')
    )
      await fs.rm(directory, { recursive: true, force: true });
  }
});
