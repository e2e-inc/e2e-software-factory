import { writeFileSync } from 'node:fs';
import { expect, test } from 'e2e';

// The host copies this file into tests/ in a fresh verifier sandbox only.
test.describe('issue holdout', () => {
  test('identifies the visible state after the requested action', async ({ app, agent, screen }) => {
    const { action, before, after } = JSON.parse(process.env.FACTORY_HOLDOUT!) as {
      action?: string;
      before: string;
      after: string;
    };
    await app.open('/');
    if (action) await agent.act(action);

    const oldText = screen.getByText(before, { visible: true });
    const newText = screen.getByText(after, { visible: true });
    await expect(oldText.or(newText)).toBeVisible();
    const observed = (await newText.isVisible()) ? 'after' : 'before';
    await expect(observed === 'after' ? oldText : newText).not.toBeVisible();
    await expect(observed === 'after' ? newText : oldText).toBeVisible();
    writeFileSync('.e2e/holdout-result', observed);
  });
});
