import { expect } from 'e2e';
import { test } from './todo-actions.ts';

test.describe('todos', { tags: ['todos'] }, () => {
  test.beforeEach(async ({ app }) => {
    await app.open('/');
  });

  const list = 'Todos';
  const title = 'Write the release notes';
  const other = 'Book the venue';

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
});
