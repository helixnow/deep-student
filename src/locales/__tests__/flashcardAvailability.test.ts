import { describe, expect, it } from 'vitest';
import enDashboard from '../en-US/generativeUi.json';
import enDesktop from '../en-US/workbench.json';
import zhDashboard from '../zh-CN/generativeUi.json';
import zhDesktop from '../zh-CN/workbench.json';

describe('flashcards available to study include new and early learning cards', () => {
  it.each([
    ['en', enDesktop, enDashboard, /\bdue\b/i],
    ['zh', zhDesktop, zhDashboard, /到期/],
  ] as const)('keeps the same meaning in %s across the desktop and review calendar', (_, desktop, dashboard, due) => {
    const calendar = dashboard.review_calendar;
    const spoken = dashboard.a11y.review_day;
    for (const label of [
      desktop.menubar.flashcardsDue,
      desktop.pomodoro.breakReview,
      desktop.emptyDesktop.tourSteps.statusBar.body,
      desktop.settings.desktopWidgets.briefing.desc,
      dashboard.workbench.briefing.due_flashcards_title,
      dashboard.workbench.briefing.due_review_title,
      calendar.due,
      spoken.replace('{{due}}', '2'),
      dashboard.export_markdown.review_due,
    ]) {
      expect(label).not.toMatch(due);
    }
    expect(calendar.due).toContain('{{count}}');
    expect(desktop.pomodoro.breakReview).toContain('{{count}}');
    expect(spoken).toContain('{{date}}');
    expect(spoken).toContain('{{due}}');
  });
});
