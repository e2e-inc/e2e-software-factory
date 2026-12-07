export type Todo = { id: string; title: string; done: boolean };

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

export function addTodo(todos: Todo[], title: string): Todo[] {
  return [...todos, { id: crypto.randomUUID(), title, done: false }];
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
