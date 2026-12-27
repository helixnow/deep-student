import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import type { Locator } from '@playwright/test';
import { PNG } from 'pngjs';
import { VideoPlayer } from '../../../src/features/learning-hub/apps/views/media/VideoPlayer';

test.use({ hasTouch: true, viewport: { width: 900, height: 800 } });

test.beforeEach(async ({ page }) => {
  await page.evaluate(() => document.documentElement.classList.add('is-android'));
});

test('the fullscreen target fits immediately when a wide loading player shrinks', async ({ mount, page }) => {
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" onError={() => {}} />);
  const fullscreen = player.getByRole('button', { name: '全屏' });
  await expect(player.getByRole('button', { name: '循环播放' })).toBeVisible();

  // Read the new layout in the same task, before a resize notification can run.
  const layouts = await fullscreen.evaluate((button) => {
    const host = button.closest<HTMLElement>('.media-video-player')!;
    host.style.height = '266px';
    return [360, 411, 430, 844].map((width) => {
      host.style.width = width + 'px';
      const r = button.getBoundingClientRect();
      const buttons = Array.from(button.parentElement!.querySelectorAll('button'));
      return {
        count: buttons.filter((b) => b.getClientRects().length).length,
        fits: r.right <= host.getBoundingClientRect().right && r.width >= 48 && r.height >= 48,
        hit: button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)),
      };
    });
  });
  expect(layouts).toEqual([3, 3, 6, 7].map(count => ({ count, fits: true, hit: true })));
});

for (const withOptions of [false, true]) {
  test(`scaled controls keep the last second and fullscreen reachable (options: ${withOptions})`, async ({ mount, page }) => {
    await page.setViewportSize({ width: 820, height: 390 });
    const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
    const player = await mount(
      <VideoPlayer
        src={source}
        fileName="lesson.webm"
        onError={() => {}}
        extraControls={withOptions ? <button aria-label="字幕" style={{ flexShrink: 0, width: 48, height: 48 }}>CC</button> : null}
        quality={withOptions ? { options: [{ value: 80, label: '1080P60+' }], value: 80, onChange: () => {} } : null}
      />,
    );
    await player.evaluate(host => {
      host.style.height = '266px';
      const video = host.querySelector('video')!;
      Object.defineProperty(video, 'duration', { value: 3600 });
      video.dispatchEvent(new Event('loadedmetadata'));
      video.dispatchEvent(new Event('loadeddata'));
    });
    const fullscreen = player.getByRole('button', { name: '全屏', exact: true });
    const speed = player.getByRole('button', { name: '播放速度' });
    await speed.press('Enter');
    await expect(page.getByRole('menuitemradio', { name: '1×', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Enter');
    await expect(speed).toBeFocused();
    await expect(speed).toHaveText('1.25×');
    for (const second of [3599, 3600]) {
      await player.locator('video').evaluate((video, second) => {
        Object.defineProperty(video, 'currentTime', { value: second, configurable: true });
        // End can arrive before the final timeupdate.
        video.dispatchEvent(new Event(second === 3600 ? 'ended' : 'timeupdate'));
      }, second);
      await expect(player).toContainText(second === 3599 ? '59:59' : /1:00:00.*1:00:00/);
      await expect(player.getByRole('slider', { name: '播放进度' })).toHaveAttribute(
        'aria-valuetext', second === 3599 ? '59:59 / 1:00:00' : '1:00:00 / 1:00:00',
      );
      const failures = await fullscreen.evaluate((button, withOptions) => {
        const host = button.closest<HTMLElement>('.media-video-player')!;
        const slider = host.querySelector('[role="slider"]')!;
        const failures: string[] = [];
        for (const scale of [0.85, 1, 1.1, 1.2, 1.25, 1.3]) {
          document.documentElement.style.setProperty('--font-size-scale', String(scale));
          for (const width of [320, 360, 420, 430, 500, 520, 544, 572, 600, 652, 768]) {
            host.style.width = width + 'px';
            const box = host.getBoundingClientRect();
            const full = button.getBoundingClientRect();
            const controls = Array.from(button.parentElement!.querySelectorAll('button'))
              .filter(b => b.getClientRects().length);
            const track = slider.getBoundingClientRect();
            if (track.width < width / 2 || track.height < 44 || track.left - box.left < 4) failures.push([scale, width, 'scrubber'].join('/'));
            for (const x of [track.left + 2, track.right - 2]) {
              if (!slider.contains(document.elementFromPoint(x, track.top + track.height * 0.2))) {
                failures.push([scale, width, 'scrubber edge'].join('/'));
              }
            }
            if (controls.length < (withOptions ? 5 : 3) || !full.width) {
              failures.push([scale, width, 'missing controls'].join('/'));
            }
            for (const control of controls) {
              const r = control.getBoundingClientRect();
              const y = r.y + r.height / 2;
              const hit = document.elementFromPoint(r.x + r.width / 2, y);
              const sameRow = Math.abs(y - full.y - full.height / 2) < 1;
              if (!sameRow || r.width < 48 || r.height < 48 || r.left < box.left + 4 || r.right > box.right - 4 || !control.contains(hit)) {
                failures.push([scale, width, control.ariaLabel].join('/'));
              }
            }
          }
        }
        return failures;
      }, withOptions);
      expect.soft(failures, `time ${second}`).toEqual([]);
    }
    await player.evaluate(host => { host.style.width = '520px'; });
    await fullscreen.tap();
    const exit = player.getByRole('button', { name: '退出全屏' });
    await expect(exit).toBeVisible();
    await exit.press('Enter');
    await expect(fullscreen).toBeVisible();
  });
}

test('a short player keeps its center play target and scrubber independently tappable', async ({ mount, page }) => {
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" onError={() => {}} />);
  const video = player.locator('video');
  await video.evaluate((video: HTMLVideoElement) => {
    Object.defineProperty(video, 'duration', { value: 60 });
    video.play = async () => { video.dataset.plays = String(Number(video.dataset.plays ?? 0) + 1); };
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('loadeddata'));
  });
  const icon = player.locator('.media-video-center-play svg');
  for (const [index, height] of [180, 180, 266, 308, 390].entries()) {
    await player.evaluate((host, { index, height }) => {
      document.documentElement.style.setProperty('--font-size-scale', index === 0 ? '1.3' : '1');
      host.style.width = index === 0 ? '320px' : '';
      host.style.height = height + 'px';
    }, { index, height });
    await expect(icon).toBeVisible();
    await player.focus();
    await page.keyboard.press('Tab');
    const circle = player.locator('.media-video-center-play > span');
    await expect(player.locator('.media-video-center-play')).toBeFocused();
    await circle.evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
    expect.soft((await circle.boundingBox())!.y).toBeGreaterThanOrEqual((await player.boundingBox())!.y);
    const focused = PNG.sync.read(await circle.screenshot({ animations: 'disabled' }));
    const middle = Math.floor(focused.width / 2);
    // The controls' gradient can dim just the lower edge of the play icon.
    for (const start of [0, focused.height - 5]) {
      const edge = [0, 1, 2, 3, 4].map(y => lightness(focused, middle, start + y));
      expect.soft(Math.max(...edge) / Math.min(...edge)).toBeGreaterThanOrEqual(4.5);
    }
    const circleBox = (await circle.boundingBox())!;
    const trackTop = (await player.getByRole('slider', { name: '播放进度' }).boundingBox())!.y;
    expect.soft(circleBox.y + circleBox.height).toBeLessThanOrEqual(trackTop);
    const center = await icon.boundingBox();
    const tapY = index === 0 ? circleBox.y + circleBox.height - 2 : center!.y + center!.height / 2;
    await page.touchscreen.tap(center!.x + center!.width / 2, tapY);
    await expect(video).toHaveAttribute('data-plays', String(index + 1));
    const scrubber = player.getByRole('slider', { name: '播放进度' });
    const track = await scrubber.boundingBox();
    const fraction = index % 2 === 0 ? 0.25 : 0.75;
    await page.touchscreen.tap(track!.x + track!.width * fraction, track!.y + track!.height / 2);
    const seek = Number(await scrubber.getAttribute('aria-valuenow'));
    expect(Math.abs(seek - 60 * fraction)).toBeLessThanOrEqual(1);
  }
});

test('an open volume slider leaves both the mute button and timeline tappable', async ({ mount, page }) => {
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" onError={() => {}} />);
  const video = player.locator('video');
  await video.evaluate((el: HTMLVideoElement) => {
    Object.defineProperty(el, 'duration', { value: 60 });
    el.dispatchEvent(new Event('loadedmetadata'));
    el.dispatchEvent(new Event('loadeddata'));
  });
  const mute = player.getByRole('button', { name: '静音', exact: true });
  const volume = player.getByRole('slider', { name: '音量' });
  await player.evaluate(host => { host.style.height = '220px'; });
  await mute.tap();
  for (const [width, scale] of [[430, 1], [652, 1], [768, 0.85], [844, 1.3]]) {
    await player.evaluate((host, { width, scale }) => {
      document.documentElement.style.setProperty('--font-size-scale', String(scale));
      host.style.width = width + 'px';
      host.style.height = '220px';
    }, { width, scale });
    const progress = (await player.getByRole('slider', { name: '播放进度' }).boundingBox())!;
    const popup = (await player.getByTestId('video-volume-slider-wrap').boundingBox())!;
    expect.soft(popup.y, width + 'px').toBeGreaterThanOrEqual(progress.y + progress.height);
    const box = (await mute.boundingBox())!;
    const track = await volume.evaluate(el => el.previousElementSibling!.getBoundingClientRect().toJSON());
    for (const fraction of [0, 0.5, 1]) {
      await page.touchscreen.tap(track.x + 1 + (track.width - 2) * fraction, track.y + track.height / 2);
      await expect(video).toHaveJSProperty('volume', fraction);
    }
    // The invisible touch area around the thumb must stay clear of the adjacent button.
    await page.touchscreen.tap(box.x + 5, box.y + box.height / 2);
    await expect(video).toHaveJSProperty('muted', true);
    await page.touchscreen.tap(box.x + box.width - 5, box.y + box.height / 2);
    await expect(video).toHaveJSProperty('muted', false);
  }
});

const luminance = (v: number) => v <= 10 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;

function lightness(image: PNG, x: number, y: number) {
  const i = 4 * (y * image.width + x);
  return 0.05 + 0.2126 * luminance(image.data[i])
    + 0.7152 * luminance(image.data[i + 1]) + 0.0722 * luminance(image.data[i + 2]);
}

// Compare ink and background on each scanline so the vertical gradient
// alone cannot pass as a visible glyph.
async function glyphContrast(locator: Locator) {
  const image = PNG.sync.read(await locator.screenshot({ animations: 'disabled' }));
  const { width, height } = image;
  let contrast = 1;
  for (let y = 0; y < height; y++) {
    const row = Array.from({ length: width }, (_, x) => lightness(image, x, y));
    const ratio = Math.max(...row) / Math.min(...row);
    contrast = Math.max(contrast, ratio);
  }
  return contrast;
}

test('play, rate and duration remain legible over a white slide', async ({ mount, page }) => {
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" onError={() => {}} />);
  await player.evaluate(host => {
    host.style.height = '400px';
    host.style.backgroundColor = 'white';
    const video = host.querySelector('video')!;
    video.style.visibility = 'hidden';
    Object.defineProperty(video, 'duration', { value: 60 });
    video.dispatchEvent(new Event('loadedmetadata'));
    video.dispatchEvent(new Event('loadeddata'));
  });
  expect(await glyphContrast(player.locator('.media-video-center-play svg'))).toBeGreaterThanOrEqual(3);
  expect(await glyphContrast(player.getByRole('button', { name: '播放速度' }))).toBeGreaterThanOrEqual(4.5);
  expect(await glyphContrast(player.getByText('/ 1:00', { exact: true }))).toBeGreaterThanOrEqual(4.5);
});

test('fullscreen title and compatibility warning stay legible on a white frame', async ({ mount, page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const hint = 'This format may not play in the built-in browser';
  const player = await mount(
    <VideoPlayer src={source} fileName="lesson.webm" compatibilityHint={hint} onError={() => {}} />,
  );
  await player.evaluate(host => {
    document.documentElement.style.setProperty('--font-size-scale', '1.3');
    host.style.height = '202px';
    host.style.backgroundColor = 'white';
    host.querySelector('video')!.style.visibility = 'hidden';
  });
  const warning = player.getByText(hint);
  expect.soft(await glyphContrast(warning)).toBeGreaterThanOrEqual(4.5);
  await player.getByRole('button', { name: '全屏', exact: true }).tap();
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
    expect.soft(await glyphContrast(player.getByText('lesson.webm'))).toBeGreaterThanOrEqual(4.5);
    expect.soft(await glyphContrast(warning)).toBeGreaterThanOrEqual(4.5);
  }
  await player.getByRole('button', { name: '退出全屏', exact: true }).tap();
});

function lightnessAt(image: PNG, fraction: number) {
  return lightness(image, Math.floor(image.width * fraction), Math.floor(image.height / 2));
}

for (const hasTouch of [false, true]) {
  test.describe(`video controls (touch: ${hasTouch})`, () => {
    test.use({ hasTouch, viewport: { width: 844, height: 390 } });

    test('paused time and duration stay legible without captions on a white frame', async ({ mount, page }) => {
      const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
      const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" onError={() => {}} />);
      await player.evaluate(host => {
        host.style.backgroundColor = 'white';
        const video = host.querySelector('video')!;
        video.style.visibility = 'hidden';
        Object.defineProperty(video, 'duration', { value: 60 });
        video.dispatchEvent(new Event('loadedmetadata'));
        video.dispatchEvent(new Event('loadeddata'));
      });
      const timer = player.locator('[role=slider] + span');
      await expect(timer).toContainText('0:00');
      await expect(timer).toContainText('1:00');
      for (const [width, scale] of [[320, 1.3], [768, 1.3], [844, 1]]) {
        await player.evaluate((host, { width, scale }) => {
          document.documentElement.style.setProperty('--font-size-scale', String(scale));
          host.style.width = width + 'px';
          host.style.height = Math.min(width * 9 / 16, 180) + 'px';
        }, { width, scale });
        // Compare each half with the same pixels under the text. The narrow layout stacks the two times.
        const ink = PNG.sync.read(await timer.screenshot({ animations: 'disabled' }));
        const background = PNG.sync.read(await timer.screenshot({
          style: '[role=slider] + span, [role=slider] + span * { -webkit-text-fill-color: transparent !important; }',
        }));
        const peaks = [1, 1];
        for (let y = 0; y < ink.height; y++) {
          for (let x = 0; x < ink.width; x++) {
            const half = Number(width === 320 ? y >= ink.height / 2 : x >= ink.width / 2);
            peaks[half] = Math.max(peaks[half], lightness(ink, x, y) / lightness(background, x, y));
          }
        }
        expect.soft(Math.min(...peaks), width + 'px').toBeGreaterThanOrEqual(4.5);
      }
    });

    test('Tab shows a contrasting focus indicator without covering the track', async ({ mount, page }) => {
      const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
      const player = await mount(<VideoPlayer src={source} fileName="lesson.webm" captionsVisible onError={() => {}} />);
      await player.evaluate(host => {
        document.documentElement.style.setProperty('--font-size-scale', '1.3');
        host.style.height = '164px';
        const video = host.querySelector('video')!;
        video.style.visibility = 'hidden';
        Object.defineProperties(video, { duration: { value: 60 }, currentTime: { value: 20 } });
        video.dispatchEvent(new Event('loadedmetadata'));
        video.dispatchEvent(new Event('timeupdate'));
      });
      const track = player.getByRole('slider', { name: '播放进度' });
      await expect(track).toHaveAttribute('aria-valuenow', '20');
      const snap = async () => PNG.sync.read(await player.screenshot({ animations: 'disabled' }));
      for (const dark of [false, true]) {
        for (const frame of ['white', 'black']) {
          await player.evaluate((host, { dark, frame }) => {
            document.documentElement.classList.toggle('dark', dark);
            host.style.backgroundColor = frame;
            (document.activeElement as HTMLElement).blur();
          }, { dark, frame });
          const before = await snap();
          await player.focus();
          for (const name of ['播放进度', '播放', '播放速度', '全屏']) {
            const control = name === '播放进度' ? track : player.getByRole('button', { name, exact: true });
            for (let i = 0; i < 10 && !(await control.evaluate(el => el.matches(':focus-visible'))); i++) {
              await page.keyboard.press('Tab');
            }
            await expect(control).toBeFocused();
            const after = await snap();
            const { x, top } = await control.evaluate(el => {
              const box = el.getBoundingClientRect();
              const host = el.closest('.media-video-player')!.getBoundingClientRect();
              // The visible track is shorter than its touch target.
              const height = el.role === 'slider' ? parseFloat(getComputedStyle(el, '::before').height) : box.height;
              return {
                x: Math.floor(box.left - host.left + box.width / 2),
                top: Math.round(box.top - host.top + (box.height - height) / 2),
              };
            });
            const ratios = [1, 2, 3, 4, 5].map(offset => {
              const a = lightness(before, x, top - offset);
              const b = lightness(after, x, top - offset);
              return Math.max(a, b) / Math.min(a, b);
            });
            expect.soft(Math.max(...ratios), [name, dark, frame].join('/')).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
      await player.getByRole('button', { name: '静音' }).focus();
      await page.keyboard.press('Tab');
      const volume = player.getByRole('slider', { name: '音量' });
      await expect(volume).toBeFocused();
      const popup = await player.getByTestId('video-volume-slider-wrap').boundingBox();
      const progress = await track.boundingBox();
      expect(popup!.y).toBeGreaterThanOrEqual(progress!.y + progress!.height);
    });

    test('separates playback, buffering and learning markers over light and dark frames', async ({ mount, page }) => {
      const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
      const player = await mount(
        <VideoPlayer
          src={source}
          fileName="lesson.webm"
          captionsVisible
          scrubberMarkers={[
            { at: 36, kind: 'checkpoint', state: 'correct' },
            { at: 50, kind: 'chapter' },
            { at: 70, kind: 'checkpoint', state: 'wrong' },
            { at: 90, kind: 'checkpoint', state: 'pending' },
          ]}
          scrubberHighlights={[{ from: 74, to: 78 }]}
          onError={() => {}}
        />,
      );
      await player.evaluate(host => {
        document.documentElement.style.setProperty('--font-size-scale', '1.3');
        host.style.height = '164px';
        const video = host.querySelector('video')!;
        video.style.visibility = 'hidden';
        Object.defineProperties(video, {
          duration: { value: 100 },
          currentTime: { value: 25 },
          buffered: { value: { length: 1, end: () => 60 } },
        });
        video.dispatchEvent(new Event('loadedmetadata'));
        video.dispatchEvent(new Event('timeupdate'));
      });
      const slider = player.getByRole('slider', { name: '播放进度' });
      await expect(slider).toHaveAttribute('aria-valuenow', '25');
      for (const dark of [false, true]) {
        for (const background of ['white', 'black']) {
          await player.evaluate((host, { dark, background }) => {
            document.documentElement.classList.toggle('dark', dark);
            host.style.backgroundColor = background;
          }, { dark, background });
          const progress = PNG.sync.read(await slider.screenshot({ animations: 'disabled' }));
          const backdrop = PNG.sync.read(await slider.screenshot({ style: '[role=slider] > * { visibility: hidden }' }));
          const played = lightnessAt(progress, 0.1);
          const buffered = lightnessAt(progress, 0.45);
          const remaining = lightnessAt(progress, 0.8);
          const scene = `dark=${dark}, frame=${background}`;
          expect.soft(played / buffered, scene).toBeGreaterThanOrEqual(3);
          expect.soft(buffered / remaining, scene).toBeGreaterThanOrEqual(3);
          expect.soft(buffered / lightnessAt(backdrop, 0.45), scene).toBeGreaterThanOrEqual(3);
          for (const position of [0.36, 0.5, 0.7, 0.76, 0.9]) {
            const marker = lightnessAt(progress, position);
            const rail = position < 0.6 ? buffered : remaining;
            expect.soft(marker / rail, `${scene}, marker ${position}`).toBeGreaterThanOrEqual(3);
            expect.soft(marker / lightnessAt(backdrop, position), scene).toBeGreaterThanOrEqual(3);
          }
          expect.soft(await glyphContrast(player.getByRole('button', { name: '播放速度' })), scene).toBeGreaterThanOrEqual(4.5);
          expect.soft(await glyphContrast(player.getByText('/ 1:40', { exact: true })), scene).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  });
}

test('a paused two-line caption stays above the track when the player gets shorter', async ({ mount, page }) => {
  const source = await page.evaluate(() => URL.createObjectURL(new MediaSource()));
  const hint = 'This format may not play in the built-in browser';
  const player = await mount(
    <VideoPlayer src={source} fileName="lesson.webm" captionsVisible compatibilityHint={hint} onError={() => {}} />,
  );
  await player.evaluate(async host => {
    document.documentElement.style.setProperty('--font-size-scale', '1.3');
    host.style.width = '844px';
    host.style.height = '308px';
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    const video = host.querySelector('video')!;
    video.style.objectFit = 'fill';
    video.muted = true;
    video.srcObject = canvas.captureStream();
    const track = video.addTextTrack('subtitles', 'English', 'en');
    track.mode = 'showing';
    track.addCue(new VTTCue(0, 60, 'Study session\nSecond line'));
    const playing = video.play();
    for (let frame = 0; frame < 6; frame++) {
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await new Promise(requestAnimationFrame);
    }
    await playing;
    video.pause();
  });
  await expect(player.locator('.media-video-center-play')).toHaveCount(0);
  await expect(player.getByText(hint)).toBeHidden();
  const scrubber = player.getByRole('slider', { name: '播放进度' });
  for (const [width, height, initial] of [[844, 266, false], [844, 164, false], [844, 164, true], [320, 180, true]] as const) {
    await player.evaluate(async (host, { width, height, initial }) => {
      if (initial) {
        // Keep the same paused frame and present the first timestamp to the controls.
        const video = host.querySelector('video')!;
        Object.defineProperty(video, 'currentTime', { value: 0, configurable: true });
        video.dispatchEvent(new Event('timeupdate'));
      } else if (height === 164) {
        // Reopening captions can leave an active, paused cue at its previous position.
        host.style.width = '360px';
        host.style.height = '202.5px';
        const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const track = host.querySelector('video')!.textTracks[0];
        await frame();
        track.mode = 'hidden';
        await frame();
        track.mode = 'showing';
        await frame();
      }
      host.style.width = width + 'px';
      host.style.height = height + 'px';
    }, { width, height, initial });
    if (initial) {
      await expect(player.getByText(hint)).toBeVisible();
      await expect(player.getByRole('button', { name: '播放', exact: true })).toBeEnabled();
    }
    const trackY = await scrubber.evaluate(slider => {
      const r = slider.querySelector('div.relative')!.getBoundingClientRect();
      return r.top - slider.closest('.media-video-player')!.getBoundingClientRect().top;
    });
    // Compare the very same frame with and without native WebVTT ink and background.
    const shot = PNG.sync.read(await player.screenshot({ animations: 'disabled' }));
    const masked = PNG.sync.read(await player.screenshot({
      style: 'video::cue { color: transparent; background: transparent; }',
    }));
    let darkest = 255;
    let brightest = 0;
    let firstRow = shot.height;
    let lastRow = -1;
    for (let y = 0; y < shot.height; y++) {
      for (let x = Math.floor(shot.width / 4); x < shot.width * 3 / 4; x++) {
        const i = (y * shot.width + x) * 4;
        if (shot.data[i] === masked.data[i]) continue;
        firstRow = Math.min(firstRow, y);
        lastRow = y;
        darkest = Math.min(darkest, shot.data[i]);
        brightest = Math.max(brightest, shot.data[i]);
      }
    }
    if (initial) {
      const warning = (await player.getByText(hint).boundingBox())!;
      expect.soft(firstRow).toBeGreaterThanOrEqual(warning.y + warning.height - (await player.boundingBox())!.y);
    }
    expect(lastRow - firstRow).toBeGreaterThan(16);
    expect(trackY - (lastRow + 1)).toBeGreaterThanOrEqual(4);
    expect((luminance(brightest) + 0.05) / (luminance(darkest) + 0.05)).toBeGreaterThanOrEqual(4.5);
  }
  await player.locator('video').evaluate((video: HTMLVideoElement) => {
    (video.srcObject as MediaStream).getTracks().forEach(track => track.stop());
  });
});
