import React from 'react';
import type { Locator, Page } from '@playwright/test';
import { ModelRemovalDialog } from '@/features/settings/components/ModelRemovalDialog';
import { PNG } from 'pngjs';
import { expect, test } from '@playwright/experimental-ct-react';
import { VendorApiKeyStatus } from '@/features/settings/components/VendorApiKeyField';
import { VendorApiKeySection } from '@/features/settings/components/VendorApiKeySection';
import { SiliconFlowSection } from '@/features/settings/components/SiliconFlowSection';

const vendor = {
  id: 'vendor-1',
  name: 'Vendor',
  providerType: 'openai',
  baseUrl: 'https://example.test/v1',
  headers: {},
};

test('renders API key reveal as an inline input-group control', async ({ mount }) => {
  const component = await mount(
    <div style={{ width: 360, padding: 24 }}>
      <VendorApiKeySection
        vendor={{ ...vendor, apiKey: 'sk-test' }}
        onSave={() => undefined}
        onClear={() => undefined}
      />
    </div>
  );

  const shell = component.locator('[data-api-key-field]');
  const input = shell.locator('input');
  const revealButton = shell.getByRole('button', { name: '显示 API 密钥' });

  await expect(shell).toBeVisible();
  await expect(input).toBeVisible();
  await expect(revealButton).toBeVisible();

  const metrics = await shell.evaluate(element => {
    const inputElement = element.querySelector('input');
    const buttonElement = element.querySelector('button');
    if (!inputElement || !buttonElement) {
      throw new Error('Expected API key field to contain input and button');
    }

    const shellStyle = window.getComputedStyle(element);
    const inputStyle = window.getComputedStyle(inputElement);
    const buttonStyle = window.getComputedStyle(buttonElement);
    const shellRect = element.getBoundingClientRect();
    const buttonRect = buttonElement.getBoundingClientRect();

    return {
      buttonPosition: buttonStyle.position,
      inputBorderWidth: inputStyle.borderWidth,
      inputPaddingLeft: inputStyle.paddingLeft,
      inputPaddingRight: inputStyle.paddingRight,
      shellOverflow: shellStyle.overflow,
      shellRadius: shellStyle.borderTopRightRadius,
      shellRight: Math.round(shellRect.right),
      buttonRight: Math.round(buttonRect.right),
    };
  });

  expect(metrics.buttonPosition).not.toBe('absolute');
  expect(metrics.inputBorderWidth).toBe('0px');
  expect(metrics.inputPaddingRight).toBe(metrics.inputPaddingLeft);
  expect(metrics.shellOverflow).toBe('hidden');
  expect(metrics.shellRadius).toBe('12px');
  expect(Math.abs(metrics.buttonRight - metrics.shellRight)).toBeLessThanOrEqual(1);
  await expect(revealButton).toHaveClass(/api-key-field__toggle/);
  await expect(revealButton).not.toHaveClass(/rounded-\[var\(--button-radius\)\]/);
});

test('does not reserve reveal-button padding for masked configured keys', async ({ mount }) => {
  const component = await mount(
    <div style={{ width: 360, padding: 24 }}>
      <VendorApiKeySection
        vendor={{ ...vendor, apiKey: '***' }}
        onSave={() => undefined}
        onClear={() => undefined}
      />
    </div>
  );

  const shell = component.locator('[data-api-key-field]');
  const input = shell.locator('input');

  await expect(shell.getByRole('button', { name: '显示 API 密钥' })).toHaveCount(0);
  await expect(input).toBeVisible();

  const padding = await input.evaluate(element => {
    const style = window.getComputedStyle(element);
    return {
      left: style.paddingLeft,
      right: style.paddingRight,
    };
  });
  expect(padding.right).toBe(padding.left);
});

test.describe('touch controls', () => {
  test.use({ viewport: { width: 360, height: 800 }, hasTouch: true });

  test('keeps all provider actions inside the panel through clear confirmation', async ({ mount }) => {
    const component = await mount(
      <div style={{ width: 296, overflow: 'hidden' }}>
        <SiliconFlowSection
          variant="inline"
          vendor={{ ...vendor, providerType: 'siliconflow', apiKey: 'fixture' }}
          onCreateConfig={() => undefined}
        />
      </div>
    );
    const panel = await component.boundingBox();
    if (!panel) throw new Error('Expected a visible provider editor');
    for (const label of ['清除', '确认清除']) {
      const clear = component.getByRole('button', { name: label, exact: true });
      await expect(clear).toBeVisible();
      await expect(clear).toHaveCSS('scale', 'none');
      await expect(component.getByRole('button')).toHaveCount(4);
      for (const button of await component.getByRole('button').all()) {
        const box = await button.boundingBox();
        if (!box) throw new Error('Expected a visible provider action');
        expect(box.x).toBeGreaterThanOrEqual(panel.x);
        expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
      }
      if (label === '清除') await clear.tap();
    }
  });
});

test('keeps credential status text legible in both themes', async ({ mount, page }) => {
  await page.setViewportSize({ width: 430, height: 932 });
  const panel = await mount(
    <div className="bg-muted p-4">
      <VendorApiKeySection vendor={vendor} onSave={() => undefined} onClear={() => undefined} />
      <SiliconFlowSection variant="inline" vendor={{ ...vendor, id: 'other', providerType: 'siliconflow' }} onCreateConfig={() => undefined} />
      <VendorApiKeyStatus status="error" />
      <VendorApiKeyStatus status="saved" />
    </div>
  );
  for (const input of await panel.locator('[data-api-key-field] input').all()) await input.fill('draft');
  await expect(panel.getByText('有未保存的更改', { exact: true })).toHaveCount(2);
  await expect(panel.locator('[aria-live="polite"] > svg + span')).toHaveText(['保存 API 密钥失败', '已保存']);
  const messages = panel.locator('[aria-live="polite"] > span');
  await expect(messages).toHaveCount(4);
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
    for (const message of await messages.all()) {
      expectTextContrast(await message.screenshot({ animations: 'disabled' }));
    }
  }
});

function expectTextContrast(screenshot: Buffer) {
  const { data } = PNG.sync.read(screenshot);
  let darkest = 1;
  let lightest = 0;
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = Array.from(data.subarray(i, i + 3), n => n / 255)
      .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    darkest = Math.min(darkest, luminance);
    lightest = Math.max(lightest, luminance);
  }
  expect((lightest + 0.05) / (darkest + 0.05)).toBeGreaterThanOrEqual(4.5);
}

for (const dark of [false, true]) {
  test(`keeps clear and confirm labels legible in the ${dark ? 'dark' : 'light'} theme`, async ({ mount, page }) => {
    await page.setViewportSize({ width: 430, height: 932 });
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
    const configured = { ...vendor, apiKey: '***' };
    const panel = await mount(
      <div className="bg-muted p-4">
        <VendorApiKeySection vendor={configured} onSave={() => undefined} onClear={() => undefined} />
        <SiliconFlowSection variant="inline" vendor={{ ...configured, id: 'other', providerType: 'siliconflow' }} onCreateConfig={() => undefined} />
      </div>
    );
    const controls = panel.getByRole('button', { name: /^(确认)?清除$/ });
    await expect(controls).toHaveCount(2);
    for (const button of await controls.all()) {
      for (const label of ['清除', '确认清除']) {
        await expect(button).toHaveText(label);
        await expect(button).toBeEnabled();
        await expectButtonContrast(page, button);
        if (label === '清除') await button.press('Enter');
      }
    }
  });
}

async function expectButtonContrast(page: Page, button: Locator) {
  for (const hovered of [false, true]) {
    if (hovered) await button.hover();
    else await page.mouse.move(0, 0);
    // Sample only the label, excluding the trash icon, border and focus ring.
    const clip = await button.evaluate(element => {
      const text = [...element.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      if (!text) throw new Error('Expected a button label');
      const range = document.createRange();
      range.selectNodeContents(text);
      return range.getBoundingClientRect().toJSON();
    });
    expectTextContrast(await page.screenshot({ clip, animations: 'disabled' }));
  }
}

test('keeps model removal confirmation legible in both themes', async ({ mount, page }) => {
  await mount(
    <ModelRemovalDialog
      summary={{ profileIds: ['model'], slots: [], skipped: 0, originals: [] }}
      busy={false}
      onCancel={() => undefined}
      onConfirm={async () => undefined}
    />
  );
  const confirm = page.getByRole('alertdialog').getByRole('button', { name: '确认删除' });
  await expect(confirm).toBeEnabled();
  await confirm.scrollIntoViewIfNeeded();
  for (const dark of [false, true]) {
    await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
    await expectButtonContrast(page, confirm);
  }
});
