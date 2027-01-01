import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { ffmpegAvailable } from '../scripts/synthetic-media.ts';
import { chrome, openChrome } from './chrome.ts';
import { fixture, selectedPair } from './fixture.ts';

test('phone-sized browser pairs, loads artwork, and plays direct and converted video', {
  skip: !chrome || !await ffmpegAvailable(), timeout: 70_000,
}, async (t) => {
  const { post, root } = await fixture(t);
  const link = selectedPair(await post('/api/pair'));
  if (!link) {
    t.skip('The host has no private network address for a phone link.');
    return;
  }
  const page = await openChrome(link.href, '900,840', path.join(root, 'chrome'), ['--autoplay-policy=no-user-gesture-required']);
  try {
    await page.phoneViewport(390, 844);
    await page.run(`
      window.waitFor = async (fn, stage) => {
        for (let n = 0; n < 250; n++) {
          const result = fn();
          if (result) return result;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error(stage + ': ' + document.body.innerText.slice(-300));
      };
      window.findButton = (text) => [...document.querySelectorAll('button')].find(el => el.textContent.trim() === text);
      (await waitFor(() => findButton('Pair device'), 'Pair button')).click();
      await waitFor(() => findButton('The Long Orbit2001'), 'Movie tile');
    `);
    const mobile = await page.run(`
      return {
        paired: (await (await fetch('/api/me')).json()).paired,
        port: location.port,
        tokenCleared: location.hash === '',
        artwork: await waitFor(() => [...document.images].some(img => img.src.endsWith('/art') && img.naturalWidth > 0), 'Artwork'),
        noOverflow: document.documentElement.scrollWidth === innerWidth,
      };
    `);
    assert.deepEqual(mobile, { paired: true, port: link.port, tokenCleared: true, artwork: true, noOverflow: true });
    if (process.env.RUBICON_FIXTURE_SCREENSHOT) await page.screenshot(process.env.RUBICON_FIXTURE_SCREENSHOT);
    const direct = await page.run(`
      findButton('The Long Orbit2001').click();
      (await waitFor(() => findButton('Play'), 'Play button')).click();
      return await waitFor(() => {
        const video = document.querySelector('video');
        return video?.currentTime > 1 && video.currentSrc.includes('/direct');
      }, 'Direct playback');
    `);
    assert.equal(direct, true);

    const converted = await page.run(`
      document.querySelector('#close').click();
      (await waitFor(() => findButton('Signal Station2002'), 'Show tile')).click();
      const episode = await waitFor(() => [...document.querySelectorAll('.episode')].find(el => el.textContent.includes('First Contact')), 'Episode');
      episode.click();
      (await waitFor(() => findButton('Play'), 'Episode play button')).click();
      return await waitFor(() => {
        const video = document.querySelector('video');
        const message = document.querySelector('.player [role=status]')?.textContent;
        if (document.querySelector('[data-convert]:not([hidden])')) {
          throw new Error(message + ' Media error: ' + (video?.error?.message ?? 'none'));
        }
        return video?.currentTime > 1 && (video.currentSrc.startsWith('blob:') || video.currentSrc.endsWith('.m3u8'));
      }, 'Converted playback');
    `);
    assert.equal(converted, true);
  } finally {
    await page.close();
  }
});
