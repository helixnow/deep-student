import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { HandoutReaderView, type HandoutDocument } from '@/features/learning-hub/components/HandoutReaderView';

const handout: HandoutDocument = {
  title: '微积分',
  summary: '函数与导数',
  sections: ['连续性', '求导法则', '微分应用'].map((heading, index) => ({
    id: 'chapter-' + index,
    heading,
    blocks: [
      { type: 'para', text: '闭区间上连续的函数有最大值和最小值。' },
      {
        type: 'checkpoint',
        id: 'quiz-' + index,
        question: '在闭区间上求最大值时还应检查什么？',
        options: ['区间端点', '只检查驻点'],
        answerIndex: 0,
        explanation: '最大值可能出现在区间端点。',
      },
    ],
  })),
};

test.use({ hasTouch: true, colorScheme: 'dark', reducedMotion: 'reduce' });

test.beforeEach(async ({ page, mount }) => {
  // The CT entry omits the app shell rules that constrain main to one viewport.
  await page.addStyleTag({ path: 'src/shared/styles/app.css' });
  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.documentElement.style.setProperty('--font-size-scale', '1.3');
  });
  await mount(
    <ScrollArea nativeScrollbars style={{ height: '100dvh' }}>
      <HandoutReaderView document={handout} />
    </ScrollArea>,
  );
});

for (const viewport of [{ width: 360, height: 800 }, { width: 844, height: 390 }]) {
  test('scrolling reaches the last quiz and its explanation at width ' + viewport.width, async ({ page }) => {
    await page.setViewportSize(viewport);
    const options = page.getByTestId('handout-checkpoint-quiz-2').getByRole('button');
    await page.mouse.move(viewport.width / 2, viewport.height / 2);
    // Assert reachability before tapping, since tap can scroll clipped ancestors itself.
    await page.mouse.wheel(0, 5000);
    await expect(options.first()).toBeInViewport({ ratio: 1 });
    await options.last().tap();
    await expect(options.last()).toHaveAttribute('aria-pressed', 'true');
    await options.first().tap();
    await expect(page.getByTestId('handout-checkpoint-score')).toContainText('100%');
    await page.mouse.wheel(0, viewport.height);
    await expect(page.getByTestId('checkpoint-explanation-quiz-2')).toBeInViewport({ ratio: 1 });
  });
}

test('landscape contents keeps keyboard navigation in the chosen chapter', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const target = page.getByRole('navigation').getByRole('button', { name: /微分应用/ });
  await target.press('Enter');
  const chapter = page.getByTestId('handout-section-chapter-2');
  await expect(chapter.getByRole('heading')).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Tab');
  await expect(chapter.getByRole('button').first()).toBeFocused();
  expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});
