// Structured outputs. Each agent ends its run with one JSON object matching its schema,
// so the pipeline never has to parse prose.

const strings = { type: 'array', items: { type: 'string' } } as const;

const evidence = {
  type: 'array',
  description: 'Files in the repository working tree that prove the change works.',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['path', 'kind', 'caption'],
    properties: {
      path: { type: 'string', description: 'Path relative to the repository root, under evidence/.' },
      kind: { type: 'string', enum: ['screenshot', 'video', 'report', 'log'] },
      caption: { type: 'string', description: 'What the file shows, in one sentence.' },
    },
  },
} as const;

export type Evidence = { path: string; kind: 'screenshot' | 'video' | 'report' | 'log'; caption: string };

export type Plan = {
  actionable: boolean;
  question: string;
  title: string;
  summary: string;
  approach: string;
  steps: string[];
  files: string[];
  acceptanceCriteria: string[];
  verification: string[];
  risks: string[];
};

export const planSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'actionable',
    'question',
    'title',
    'summary',
    'approach',
    'steps',
    'files',
    'acceptanceCriteria',
    'verification',
    'risks',
  ],
  properties: {
    actionable: {
      type: 'boolean',
      description: 'False when the issue cannot be built without an answer from its author.',
    },
    question: { type: 'string', description: 'When not actionable: the question for the author. Otherwise empty.' },
    title: { type: 'string', description: 'Pull request title, imperative mood, under 70 characters.' },
    summary: { type: 'string' },
    approach: { type: 'string' },
    steps: strings,
    files: { ...strings, description: 'Files to create or change.' },
    acceptanceCriteria: strings,
    verification: { ...strings, description: 'e2e tests and evidence that will prove each criterion.' },
    risks: strings,
  },
} as const;

export type Implementation = {
  summary: string;
  changes: { path: string; description: string }[];
  tests: { file: string; name: string; behavior: string }[];
  evidence: Evidence[];
  commands: { command: string; outcome: string }[];
  notes: string;
};

export const implementationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'changes', 'tests', 'evidence', 'commands', 'notes'],
  properties: {
    summary: { type: 'string', description: 'What changed and why, for the pull request description.' },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'description'],
        properties: { path: { type: 'string' }, description: { type: 'string' } },
      },
    },
    tests: {
      type: 'array',
      description: 'e2e tests that prove the change.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'name', 'behavior'],
        properties: { file: { type: 'string' }, name: { type: 'string' }, behavior: { type: 'string' } },
      },
    },
    evidence,
    commands: {
      type: 'array',
      description: 'Verification commands you ran and how they ended.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['command', 'outcome'],
        properties: { command: { type: 'string' }, outcome: { type: 'string' } },
      },
    },
    notes: { type: 'string', description: 'Anything the reviewer should know. Empty when there is nothing.' },
  },
} as const;

export type Finding = { severity: 'blocking' | 'suggestion'; path: string; line: number; body: string };

export type Review = {
  verdict: 'approve' | 'request_changes';
  summary: string;
  checks: { name: string; passed: boolean; details: string }[];
  findings: Finding[];
  evidence: Evidence[];
};

export const reviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'checks', 'findings', 'evidence'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    summary: { type: 'string' },
    checks: {
      type: 'array',
      description: 'Your test audit and any exploration that ran. Explain skipped exploration in the summary.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'passed', 'details'],
        properties: { name: { type: 'string' }, passed: { type: 'boolean' }, details: { type: 'string' } },
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'path', 'line', 'body'],
        properties: {
          severity: { type: 'string', enum: ['blocking', 'suggestion'] },
          path: { type: 'string', description: 'File the finding is about. Empty for a general finding.' },
          line: { type: 'integer', description: 'Line in the new version of the file, or 0.' },
          body: { type: 'string' },
        },
      },
    },
    evidence,
  },
} as const;

export type MergeOutcome = { merged: boolean; sha: string; reason: string };

export const mergeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['merged', 'sha', 'reason'],
  properties: {
    merged: { type: 'boolean' },
    sha: { type: 'string', description: 'The merge commit SHA, or empty.' },
    reason: { type: 'string', description: 'Why the pull request was merged or not.' },
  },
} as const;
