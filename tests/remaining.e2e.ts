import { expect } from 'e2e';
import { test } from './todo-actions.ts';

test.describe('remaining count', { tags: ['todos'] }, () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/');
  });

  const remaining = 'Remaining';
  const title = 'Write the release notes';
  const other = 'Book the venue';
  const third = 'Order the snacks';

  test('counts a new todo as remaining', async ({ todos, screen }) => {
    await todos.add(title);

    await expect(screen.getByRole('checkbox', title)).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('1 remaining');
  });

  test('counts each added todo', async ({ todos, screen }) => {
    await todos.add(other);
    await screen.getByRole('checkbox', other).waitFor();

    await todos.add(title);

    await expect(screen.getByRole('checkbox', title)).toBeVisible();
    await expect(screen.getByRole('status', remaining)).toHaveText('2 remaining');
  });

  test('excludes a completed todo', async ({ todos, screen }) => {
    const todo = screen.getByRole('checkbox', title);
    await todos.add(other);
    await todos.add(title);
    await todo.waitFor();

    // The second todo shown: this list adds new todos at the end.
    await todos.complete(title);

    await expect(todo).toBeChecked();
    await expect(screen.getByRole('checkbox', other)).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('1 remaining');
  });

  test('excludes every completed todo among several', async ({ todos, screen }) => {
    const todo = screen.getByRole('checkbox', title);
    await todos.add(other);
    await todos.add(title);
    await todos.add(third);
    await screen.getByRole('checkbox', third).waitFor();

    await todos.complete(title);

    await expect(todo).toBeChecked();
    await expect(screen.getByRole('checkbox', other)).not.toBeChecked();
    await expect(screen.getByRole('checkbox', third)).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('2 remaining');
  });

  test('counts a todo again when it is unchecked', async ({ todos, screen }) => {
    const todo = screen.getByRole('checkbox', title);
    await todos.add(other);
    await todos.add(title);
    await todo.waitFor();
    await todos.complete(title);
    await screen.getByRole('checkbox', title, { checked: true }).waitFor();

    await todos.reopen(title);

    await expect(todo).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('2 remaining');
  });

  test('shows zero when every todo is done', async ({ todos, screen }) => {
    const todo = screen.getByRole('checkbox', title);
    await todos.add(title);
    await todo.waitFor();

    await todos.complete(title);

    await expect(todo).toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('0 remaining');
  });

  test('drops a deleted todo from the count', async ({ todos, screen }) => {
    await todos.add(other);
    await todos.add(title);
    await screen.getByRole('checkbox', title).waitFor();

    await todos.remove(title);

    await expect(screen.getByRole('checkbox', title)).toHaveCount(0);
    await expect(screen.getByRole('checkbox', other)).toBeVisible();
    await expect(screen.getByRole('status', remaining)).toHaveText('1 remaining');
  });

  test('keeps the count when a done todo is deleted', async ({ todos, screen }) => {
    await todos.add(other);
    await todos.add(title);
    await screen.getByRole('checkbox', title).waitFor();
    await todos.complete(title);
    await screen.getByRole('checkbox', title, { checked: true }).waitFor();

    await todos.remove(title);

    await expect(screen.getByRole('checkbox', title)).toHaveCount(0);
    await expect(screen.getByRole('checkbox', other)).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('1 remaining');
  });

  test('hides the count when the list is empty', async ({ screen }) => {
    await expect(screen.getByText('Nothing to do yet.')).toBeVisible();
    await expect(screen.getByRole('status', remaining)).toBeHidden();
  });

  test('keeps the count after a reload', async ({ todos, app, screen }) => {
    await todos.add(other);
    await todos.add(title);
    await screen.getByRole('checkbox', title).waitFor();
    await todos.complete(title);
    await screen.getByRole('checkbox', title, { checked: true }).waitFor();

    await app.open('/');

    await expect(screen.getByRole('checkbox', title)).toBeChecked();
    await expect(screen.getByRole('checkbox', other)).not.toBeChecked();
    await expect(screen.getByRole('status', remaining)).toHaveText('1 remaining');
  });
});
