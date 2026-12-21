import { test as base } from 'e2e';

type TodoActions = Record<'add' | 'complete' | 'reopen' | 'remove', (title: string) => Promise<void>>;

export const test = base.extend<{ todos: TodoActions }>({
  todos: async ({ agent, screen }, use) => {
    // GitHub withholds the model key on fork PRs. Keep the same scenarios and assertions in Chromium.
    if (process.env.E2E_FORK_PR === 'true') {
      await use({
        add: async (title) => {
          await screen.getByRole('textbox', 'New todo').fill(title);
          await screen.getByRole('button', 'Add').tap();
        },
        complete: (title) => screen.getByRole('checkbox', title).check(),
        reopen: (title) => screen.getByRole('checkbox', title).uncheck(),
        remove: (title) => screen.getByRole('button', `Delete ${title}`).tap(),
      });
      return;
    }

    const act = async (instruction: string, title: string) => {
      await agent.act(instruction, { params: { title } });
    };
    await use({
      add: (title) => act('Add a todo named {title}', title),
      complete: (title) => act('Mark {title} as done', title),
      reopen: (title) => act('Mark {title} as not done', title),
      remove: (title) => act('Delete the todo named {title}', title),
    });
  },
});
