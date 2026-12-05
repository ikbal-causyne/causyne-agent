import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  assessDecisionRequirement,
  isMutatingToolCall,
  requiresImplementationPlan,
  shouldExposeDecisionTool
} from '../src/decisionPolicy.js';
import { normalizePlanUpdate } from '../src/implementationPlan.js';
import { requestDecision } from '../src/tools/requestDecision.js';
import { updatePlan } from '../src/tools/updatePlan.js';
import { DecisionLayer } from '../src/tui/dialogs.js';
import { askSelect, askDecision, fallbackQuestion } from '../src/tui/ask.js';
import { PassThrough } from 'node:stream';
import { AgentLoop } from '../src/agentLoop.js';

const REQUEST = {
  id: 'architecture-runtime',
  kind: 'architecture',
  header: 'Runtime choice',
  question: 'Which runtime should this subsystem use?',
  reason: 'The choice changes packaging and maintenance.',
  options: [
    { id: 'node', label: 'Node.js', description: 'Use the existing runtime.' },
    { id: 'rust', label: 'Rust', description: 'Introduce a native runtime.' }
  ],
  allowCustom: true
};

describe('durable decision policy', () => {
  test('requires a choice for an unresolved architecture alternative', () => {
    const result = assessDecisionRequirement('Should we use TypeScript or Rust for the runtime architecture?');
    assert.equal(result.required, true);
    assert.equal(result.kind, 'architecture');
  });

  test('respects a direct user architecture choice', () => {
    assert.equal(assessDecisionRequirement('We decided to use TypeScript for the runtime migration.').required, false);
    assert.equal(assessDecisionRequirement('Use TypeScript for this migration.').required, false);
    assert.equal(assessDecisionRequirement('Change the database schema to add a last_seen column.').required, false);
  });

  test('requires plans for complex builds without treating reads as mutations', () => {
    assert.equal(requiresImplementationPlan('Integrate a plugin system', 'integrate', 'medium'), true);
    assert.equal(isMutatingToolCall('fs_write', { path: 'x.ts' }), true);
    assert.equal(isMutatingToolCall('sysRun', { command: 'git status --short' }), false);
  });

  test('treats test runners and syntax checks as non-mutating verification', () => {
    assert.equal(isMutatingToolCall('sysRun', { command: 'node /workspace/proposal/kartu-hafalan-juz-30/test_suite.js' }), false);
    assert.equal(isMutatingToolCall('sysRun', { command: `node -e 'const test = require("node:test"); const assert = require("node:assert");'` }), false);
    assert.equal(isMutatingToolCall('sysRun', { command: 'node --check /workspace/data.js && node --check /workspace/index.html' }), false);
    assert.equal(isMutatingToolCall('run_command', { command: 'npm run test' }), false);
    assert.equal(isMutatingToolCall('sysRun', { command: 'pytest tests/unit' }), false);
    assert.equal(isMutatingToolCall('sysRun', { command: 'python3 -m unittest discover' }), false);
    assert.equal(isMutatingToolCall('sysRun', { command: 'rm -rf /workspace/temp' }), true);
    assert.equal(isMutatingToolCall('run_command', { command: 'npm install express' }), true);
  });

  test('Mode C cannot bypass unresolved architecture or plan checkpoints', () => {
    const loop = {
      config: { autonomyMode: 'C' },
      _decisionRequirement: { required: true },
      _decisionResolved: false,
      _implementationPlanRequired: true,
      _implementationPlan: []
    };
    const checkpoint = AgentLoop.prototype.mutationCheckpoint.bind(loop);
    assert.match(checkpoint('fs_write', { path: 'x.ts' }), /ARCHITECTURE_DECISION_REQUIRED/);

    loop._decisionResolved = true;
    assert.match(checkpoint('fs_write', { path: 'x.ts' }), /IMPLEMENTATION_PLAN_REQUIRED/);

    loop._implementationPlan = [{ id: 'write', step: 'Write the module', status: 'in_progress' }];
    assert.equal(checkpoint('fs_write', { path: 'x.ts' }), null);
    assert.equal(checkpoint('fs_read', { path: 'x.ts' }), null);
  });
});

describe('implementation plan contract', () => {
  test('accepts one active step and reports it to the active loop', async () => {
    let received = null;
    const result = await updatePlan.execute({
      explanation: 'Begin with the contract.',
      plan: [
        { id: 'contract', step: 'Define the contract', status: 'in_progress' },
        { id: 'wire', step: 'Wire the runtime', status: 'pending' }
      ]
    }, { parentLoop: { updateImplementationPlan: update => { received = update; } } });

    assert.equal(result.success, true);
    assert.equal(received.plan[0].status, 'in_progress');
    assert.match(result.output, /0\/2 completed/);
  });

  test('rejects multiple active steps', () => {
    assert.throws(() => normalizePlanUpdate({ plan: [
      { id: 'one', step: 'First', status: 'in_progress' },
      { id: 'two', step: 'Second', status: 'in_progress' }
    ] }), /Only one plan step/);
  });
});

describe('structured decision interaction', () => {
  test('passes normalized choices to the loop', async () => {
    let captured = null;
    const result = await requestDecision.execute({
      kind: REQUEST.kind,
      header: REQUEST.header,
      question: REQUEST.question,
      reason: REQUEST.reason,
      options: REQUEST.options
    }, {
      parentLoop: {
        requestDecision: async request => {
          captured = request;
          return { requestId: request.id, optionId: 'node', label: 'Node.js', custom: false };
        }
      }
    });

    assert.equal(result.success, true);
    assert.equal(captured.allowCustom, true);
    assert.equal(captured.options.length, 2);
    assert.equal(result.decision.optionId, 'node');
  });

  test('supports keyboard selection and a custom answer', () => {
    let selected = null;
    const choice = new DecisionLayer({ request: REQUEST, onAnswer: answer => { selected = answer; } });
    assert.equal(choice.key({ name: 'down' }), 'handled');
    assert.equal(choice.key({ name: 'enter' }), 'close');
    assert.equal(selected.optionId, 'rust');

    let custom = null;
    const layer = new DecisionLayer({ request: REQUEST, onAnswer: answer => { custom = answer; } });
    layer.key({ name: 'down' });
    layer.key({ name: 'down' });
    assert.equal(layer.key({ name: 'enter' }), 'handled');
    layer.key({ name: 'paste', text: 'Use a WASI component' });
    assert.equal(layer.key({ name: 'enter' }), 'close');
    assert.deepEqual(custom, {
      requestId: REQUEST.id,
      optionId: null,
      label: 'Use a WASI component',
      custom: true
    });
  });

  test('dismissal is explicit and safe', () => {
    let answer = 'unset';
    const layer = new DecisionLayer({ request: REQUEST, onAnswer: value => { answer = value; } });
    assert.equal(layer.key({ name: 'escape' }), 'close');
    assert.equal(answer, null);
  });

  test('custom answer input clamps row width, cursor bounds, and sanitizes escapes', () => {
    const layer = new DecisionLayer({ request: REQUEST });
    layer.key({ name: 'down' });
    layer.key({ name: 'down' });
    layer.key({ name: 'enter' });
    layer.key({ name: 'paste', text: 'custom\x1b[2J ' + 'x'.repeat(80) });
    const rows = layer.body(24, 6);
    assert.equal(rows.some(row => row.includes('\x1b[2J')), false);
    assert.ok(layer.cursor.x <= 23, `expected cursor.x <= 23, got ${layer.cursor.x}`);
    assert.ok(layer.cursor.y < rows.length, `expected cursor.y < ${rows.length}, got ${layer.cursor.y}`);
  });

  test('triggers decisions on significant destructive boundaries and underspecified major builds', () => {
    const destructive = assessDecisionRequirement('Drop and reset the production database schema');
    assert.equal(destructive.required, true);
    assert.equal(destructive.kind, 'security');

    const underspecified = assessDecisionRequirement('Build a full-stack SaaS platform for teams');
    assert.equal(underspecified.required, true);
    assert.equal(underspecified.kind, 'architecture');

    const specified = assessDecisionRequirement('Build a full-stack SaaS app with Next.js and PostgreSQL');
    assert.equal(specified.required, false);

    assert.equal(shouldExposeDecisionTool('Build a new billing module with webhooks', true), true);
    assert.equal(shouldExposeDecisionTool('hello', true), false);
    assert.equal(shouldExposeDecisionTool('What is TypeScript?', true), false);
    assert.equal(shouldExposeDecisionTool('Build a new billing module with webhooks', false), false);
  });

  test('supports recommended options, multiSelect, multi-question batches, and TUI number hotkeys', async () => {
    let captured = null;
    const result = await requestDecision.execute({
      kind: 'architecture',
      header: 'App Architecture',
      question: 'Which architecture should we use?',
      reason: 'Defines state management, persistence, and deployment.',
      options: [
        { id: 'modular', label: 'Modular monolith', description: 'Single deployable service with clean domains.', recommended: true },
        { id: 'edge', label: 'Edge functions', description: 'Stateless workers with managed DB.' },
        { id: 'micro', label: 'Microservices', description: 'Separate services per domain.' }
      ],
      questions: [
        {
          header: 'Architecture',
          question: 'Which architecture should we use?',
          options: [
            { id: 'modular', label: 'Modular monolith', description: 'Single deployable service.', recommended: true },
            { id: 'edge', label: 'Edge functions', description: 'Stateless workers.' },
            { id: 'micro', label: 'Microservices', description: 'Separate services.' }
          ]
        },
        {
          header: 'Capabilities',
          question: 'Which features should be included?',
          multiSelect: true,
          options: [
            { id: 'auth', label: 'Authentication', description: 'Email and OAuth sign-in.' },
            { id: 'billing', label: 'Billing', description: 'Subscription checkout.' },
            { id: 'analytics', label: 'Analytics', description: 'Usage metrics dashboard.' }
          ]
        }
      ]
    }, {
      parentLoop: {
        requestDecision: async request => {
          captured = request;
          return {
            requestId: request.id,
            optionId: 'modular',
            selectedOptionIds: ['modular', 'auth', 'billing'],
            label: 'Architecture: Modular monolith | Capabilities: Authentication; Billing',
            custom: false
          };
        }
      }
    });

    assert.equal(result.success, true);
    assert.equal(captured.allowCustom, true);
    assert.equal(captured.options[0].recommended, true);
    assert.equal(captured.questions.length, 2);
    assert.equal(captured.questions[1].multiSelect, true);

    // TUI DecisionLayer number key '1' immediately selects option 1 and renders (Recommended)
    let picked = null;
    const numLayer = new DecisionLayer({
      request: {
        ...REQUEST,
        options: [
          { id: 'node', label: 'Node.js', description: 'Use existing runtime.', recommended: true },
          { id: 'rust', label: 'Rust', description: 'Introduce native runtime.' }
        ]
      },
      onAnswer: value => { picked = value; }
    });
    const renderedRows = numLayer.body(80, 20).join('\n');
    assert.match(renderedRows, /Recommended/);
    assert.match(renderedRows, /Other/);
    assert.equal(numLayer.key({ name: 'char', text: '1' }), 'close');
    assert.equal(picked.optionId, 'node');

    // Number key '3' opens Other custom answer mode directly
    const otherLayer = new DecisionLayer({ request: REQUEST });
    assert.equal(otherLayer.key({ name: 'char', text: '3' }), 'handled');
    assert.equal(otherLayer.customMode, true);
  });

  test('ask helpers guard nullish requests/items and fallbackQuestion resolves null on EOF', async () => {
    assert.equal(await askSelect(null), null);
    assert.equal(await askSelect({ items: null }), null);
    assert.equal(await askDecision(null), null);
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = fallbackQuestion('Continue?', { input, output });
    input.end();
    const result = await pending;
    assert.equal(result, null);
  });
});
