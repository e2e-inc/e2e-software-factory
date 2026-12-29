// deadline is a calendar day (YYYY-MM-DD), kept as a string so time zones cannot shift it.
export type Todo = { id: string; title: string; done: boolean; deadline?: string };

const STORAGE_KEY = 'todos';

export function loadTodos(storage: Storage): Todo[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(parsed) ? (parsed as Todo[]) : [];
  } catch {
    return [];
  }
}

export function saveTodos(storage: Storage, todos: Todo[]): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(todos));
}

export function addTodo(todos: Todo[], title: string, deadline?: string): Todo[] {
  const todo: Todo = { id: crypto.randomUUID(), title, done: false };
  if (deadline) todo.deadline = deadline;
  return [...todos, todo];
}

export function toggleTodo(todos: Todo[], id: string): Todo[] {
  return todos.map((todo) => (todo.id === id ? { ...todo, done: !todo.done } : todo));
}

export function removeTodo(todos: Todo[], id: string): Todo[] {
  return todos.filter((todo) => todo.id !== id);
}

export function countRemaining(todos: Todo[]): number {
  return todos.filter((todo) => !todo.done).length;
}
