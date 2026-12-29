import { describe, expect } from 'e2e';
import { test } from './todo-actions.ts';

test.describe('todos', { tags: ['todos'] }, () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/');
  });

  const list = 'Todos';
  const title = 'Write the release notes';
  const other = 'Book the venue';
  const deadlineField = 'Deadline (optional)';

  test('adds a todo to the list', async ({ todos, screen }) => {
    await todos.add(title);

    await expect(screen.getByRole('checkbox', title)).not.toBeChecked();
    await expect(screen.getByRole('list', list).getByRole('listitem')).toHaveCount(1);
  });

  test('marks a todo as done', async ({ todos, screen }) => {
    const todo = screen.getByRole('checkbox', title);
    await todos.add(other);
    await todos.add(title);
    await todo.waitFor();

    // The second todo shown: this list adds new todos at the end.
    await todos.complete(title);

    await expect(todo).toBeChecked();
    await expect(screen.getByRole('checkbox', other)).not.toBeChecked();
  });

  test('deletes a todo', async ({ todos, screen }) => {
    await todos.add(other);
    await todos.add(title);
    await screen.getByRole('checkbox', title).waitFor();

    await todos.remove(title);

    await expect(screen.getByRole('checkbox', title)).toHaveCount(0);
    await expect(screen.getByRole('checkbox', other)).toBeVisible();
  });

  test('ignores an empty submission', async ({ screen }) => {
    // An exact interaction: the empty submit is the point of the test.
    await screen.getByRole('button', 'Add').tap();

    await expect(screen.getByRole('list', list).getByRole('listitem')).toHaveCount(0);
  });

  describe('deadlines', () => {
    const titleDeadline = '2027-03-14';
    const otherDeadline = '2027-01-05';

    test('shows the selected deadline on each todo', async ({ todos, screen }) => {
      await todos.add(other, otherDeadline);
      await screen.getByRole('checkbox', other).waitFor();

      await todos.add(title, titleDeadline);

      const row = (name: string) =>
        screen
          .getByRole('list', list)
          .getByRole('listitem')
          .filter({ has: screen.getByRole('checkbox', name) });
      await expect(row(title).getByText(/^Due /)).toHaveText(`Due ${titleDeadline}`);
      await expect(row(other).getByText(/^Due /)).toHaveText(`Due ${otherDeadline}`);
      await expect(screen.getByRole('checkbox', title)).toHaveCount(1);
    });

    test('does not carry a deadline into the next todo', async ({ todos, screen }) => {
      await todos.add(other, otherDeadline);
      await screen.getByRole('checkbox', other).waitFor();

      // Title only: the date field is left untouched.
      await todos.add(title);

      const row = (name: string) =>
        screen
          .getByRole('list', list)
          .getByRole('listitem')
          .filter({ has: screen.getByRole('checkbox', name) });
      await expect(row(title)).toBeVisible();
      await expect(row(title).getByText(/^Due /)).toHaveCount(0);
      await expect(row(other).getByText(/^Due /)).toHaveText(`Due ${otherDeadline}`);
      await expect(screen.getByLabel(deadlineField)).toHaveValue('');
    });

    test('restores deadlines alongside older todos', async ({ todos, app, browser, screen }) => {
      // A record saved before deadlines existed: only id, title and done.
      await browser.evaluate(
        (saved: string) => {
          localStorage.setItem('todos', saved);
          return null;
        },
        JSON.stringify([{ id: 'legacy-1', title: other, done: false }]),
      );
      await app.open('/');
      await screen.getByRole('checkbox', other).waitFor();
      await todos.add(title, titleDeadline);
      await screen.getByRole('checkbox', title).waitFor();

      await app.open('/');

      const row = (name: string) =>
        screen
          .getByRole('list', list)
          .getByRole('listitem')
          .filter({ has: screen.getByRole('checkbox', name) });
      await expect(row(title).getByText(/^Due /)).toHaveText(`Due ${titleDeadline}`);
      await expect(row(other)).toBeVisible();
      await expect(row(other).getByText(/^Due /)).toHaveCount(0);
    });
  });
});
