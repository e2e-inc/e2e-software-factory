import { existsSync, readFileSync, statSync } from 'node:fs';
import { test, expect } from 'e2e';

const root = new URL('../', import.meta.url);
const readme = readFileSync(new URL('README.md', root), 'utf8');
const packageJson = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')) as {
  scripts: Record<string, string>;
};
const cli = readFileSync(new URL('factory/src/cli.ts', root), 'utf8');

/** Everything before the first `## ` heading: the title, the summary, and the hero image. */
const intro = readme.slice(0, readme.indexOf('\n## '));

/** Markdown links and images, plus `src`/`srcset`/`href` attributes, outside fenced code blocks. */
function targets(markdown: string): string[] {
  const prose = markdown.replace(/```[\s\S]*?```/g, '');
  const links = [...prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? '');
  const attributes = [...prose.matchAll(/\b(?:src|srcset|href)="([^"]+)"/g)].map((match) => match[1] ?? '');
  return [...links, ...attributes];
}

const isRelative = (target: string) => !/^[a-z]+:/i.test(target) && !target.startsWith('#');
const nonEmptyFile = (path: string) => existsSync(new URL(path, root)) && statSync(new URL(path, root)).size > 0;

test.describe('readme', { tags: ['docs'] }, () => {
  test('follows the e2e example outline', () => {
    const headings = [...readme.matchAll(/^(#{1,2}) (.+)$/gm)].map((match) => `${match[1]} ${match[2]}`);

    expect(headings).toEqual([
      '# e2e-software-factory',
      '## How it works',
      '## Getting started',
      '## End-to-end tests',
      '## Scripts',
    ]);
  });

  test('introduces the factory, e2e, and an example of its output before the first section', () => {
    const hero = intro.match(/!\[([^\]]+)\]\(([^)]+)\)/);

    expect(intro).toContain('`factory`');
    expect(intro).toContain('merged pull request');
    expect(intro).toContain('[e2e](https://www.npmjs.com/package/e2e)');
    expect(hero?.[2]).toBe('docs/screenshot.png');
    expect(hero?.[1]).toContain('remaining');
  });

  test('links only to files and folders that exist in the checkout', () => {
    const relative = targets(readme).filter(isRelative);
    const missing = relative.filter((target) => !existsSync(new URL(target, root)));

    expect(relative).toEqual(
      expect.arrayContaining([
        'tests/todos.e2e.ts',
        'tests/remaining.e2e.ts',
        'tests/factory-agents.e2e.ts',
        'tests/readme.e2e.ts',
        'e2e.config.ts',
        'factory.config.ts',
        '.github/workflows/factory.yml',
        'factory/prompts',
      ]),
    );
    expect(relative.filter((target) => target.startsWith('evidence/'))).toEqual([]);
    expect(missing).toEqual([]);
  });

  test('lists only commands this checkout supports in the scripts table', () => {
    const section = readme.slice(readme.indexOf('\n## Scripts'));
    const commands = [...section.matchAll(/^\| `pnpm ([^`]+)`/gm)].map((match) => match[1] ?? '');
    const unsupported = commands.filter((command) => {
      const [script = '', subcommand] = command.split(' ');
      if (script === 'factory') return !cli.includes(`case '${subcommand}':`);
      return !(script in packageJson.scripts);
    });

    expect(commands).toEqual(
      expect.arrayContaining(['dev', 'check', 'test:e2e', 'factory run <issue>', 'factory doctor', 'factory smoke']),
    );
    expect(unsupported).toEqual([]);
  });

  test('resolves the hero image and both footer logo variants to local assets', () => {
    const footer = readme.slice(readme.lastIndexOf('<a href='));
    const images = [...targets(intro), ...targets(footer)].filter(isRelative);

    expect(footer).toContain('<a href="https://e2e.com">');
    expect(footer).toContain('<source media="(prefers-color-scheme: dark)" srcset="docs/e2e-logo-white.png">');
    expect(footer).toContain('<img src="docs/e2e-logo-black.png" alt="e2e"');
    expect(images).toEqual(['docs/screenshot.png', 'docs/e2e-logo-white.png', 'docs/e2e-logo-black.png']);
    expect(images.filter((image) => !nonEmptyFile(image))).toEqual([]);
  });
});
