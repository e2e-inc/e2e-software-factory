import './style.css';
import { addTodo, countRemaining, loadTodos, removeTodo, saveTodos, toggleTodo, type Todo } from './todos.ts';

const form = document.querySelector<HTMLFormElement>('.add-form')!;
const input = document.querySelector<HTMLInputElement>('#new-todo')!;
const deadlineInput = document.querySelector<HTMLInputElement>('#new-deadline')!;
const list = document.querySelector<HTMLUListElement>('.todo-list')!;
const empty = document.querySelector<HTMLParagraphElement>('.empty')!;
const remaining = document.querySelector<HTMLParagraphElement>('.remaining')!;

let todos: Todo[] = loadTodos(localStorage);

function update(next: Todo[]): void {
  todos = next;
  saveTodos(localStorage, todos);
  render();
}

function render(): void {
  list.replaceChildren(
    ...todos.map((todo) => {
      const item = document.createElement('li');
      item.className = todo.done ? 'todo done' : 'todo';

      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.id = `todo-${todo.id}`;
      checkbox.checked = todo.done;
      checkbox.addEventListener('change', () => update(toggleTodo(todos, todo.id)));

      const label = document.createElement('label');
      label.htmlFor = checkbox.id;
      label.textContent = todo.title;

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Delete';
      remove.setAttribute('aria-label', `Delete ${todo.title}`);
      remove.addEventListener('click', () => update(removeTodo(todos, todo.id)));

      item.append(checkbox, label);
      if (todo.deadline) {
        const due = document.createElement('span');
        due.className = 'deadline';
        due.textContent = `Due ${todo.deadline}`;
        item.append(due);
      }
      item.append(remove);
      return item;
    }),
  );
  empty.hidden = todos.length > 0;
  remaining.textContent = `${countRemaining(todos)} remaining`;
  remaining.hidden = todos.length === 0;
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const title = input.value.trim();
  if (!title) return;
  update(addTodo(todos, title, deadlineInput.value));
  input.value = '';
  deadlineInput.value = '';
  input.focus();
});

render();
