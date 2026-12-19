import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

let script: () => AsyncGenerator<any> = async function* () {};
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: { query: () => script() } });
const { ClaudeProvider, mapClaudeMessage } = await import('../src/providers/claude.ts');

const assistant = (...content: any[]) => ({ type: 'assistant', message: { content } });
const user = (...content: any[]) => ({ type: 'user', message: { content } });

describe('mapClaudeMessage', () => {
  it('is exposed as ClaudeProvider.mapMessage', () => {
    assert.equal(ClaudeProvider.mapMessage, mapClaudeMessage);
  });

  it('maps text and each tool_use kind, keeping the state immutable', () => {
    const before = new Map();
    const { events, toolUses } = mapClaudeMessage(assistant(
      { type: 'text', text: 'hi' },
      { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls /' } },
      { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/a.ts' } },
      { type: 'tool_use', id: 'w', name: 'Write', input: { file_path: '/b.ts', content: 'x' } },
      { type: 'tool_use', id: 'e', name: 'NotebookEdit', input: { notebook_path: '/n.ipynb' } },
      { type: 'tool_use', id: 'm', name: 'mcp__host__x', input: {} },
    ), before);
    assert.equal(before.size, 0);
    assert.deepEqual(events, [
      { type: 'output', content: 'hi' },
      { type: 'command', content: 'bash: {"command":"ls /"}', metadata: { command: 'ls /' } },
      { type: 'file_read', content: 'Read: {"file_path":"/a.ts"}', metadata: { file: '/a.ts' } },
      { type: 'file_write', content: 'write: {"file_path":"/b.ts","content":"x"}', metadata: { file: '/b.ts' } },
      { type: 'file_edit', content: 'NotebookEdit: {"notebook_path":"/n.ipynb"}', metadata: { file: '/n.ipynb' } },
      { type: 'tool_call', content: 'mcp__host__x: {}' },
    ]);
    assert.deepEqual([...toolUses.keys()], ['b', 'r', 'w', 'e', 'm']);
    assert.deepEqual(toolUses.get('b'), { name: 'Bash', command: 'ls /' });
  });

  it('cuts long string values in the content only', () => {
    const long = 'x'.repeat(3000);
    const { events } = mapClaudeMessage(assistant({ type: 'tool_use', id: 'b', name: 'Bash', input: { command: long } }), new Map());
    assert.equal(events[0].metadata?.command, long);
    assert.ok(events[0].content.includes(`${'x'.repeat(1999)}…`));
    assert.ok(!events[0].content.includes('x'.repeat(2000)));
  });

  it('maps Bash results to the last 50 lines and errors of any tool', () => {
    const state = new Map([['b', { name: 'Bash', command: 'seq 60' }], ['r', { name: 'Read' }], ['q', { name: 'Bash' }]]);
    const out = Array.from({ length: 60 }, (_, i) => String(i + 1)).join('\n') + '\n\n';
    const { events, toolUses } = mapClaudeMessage(user(
      { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'text', text: out }] },
      { type: 'tool_result', tool_use_id: 'r', content: 'file text' },
      { type: 'tool_result', tool_use_id: 'q', content: '   ' },
      { type: 'tool_result', tool_use_id: 'zz', is_error: true, content: '' },
    ), state);
    assert.equal(toolUses.size, 0);
    assert.equal(events.length, 3);
    assert.equal(events[0].content.split('\n')[0], '11');
    assert.equal(events[0].content.split('\n').length, 50);
    assert.deepEqual(events[0].metadata, { command: 'seq 60' });
    assert.deepEqual(events[1], { type: 'command_output', content: '[no output]' });
    assert.deepEqual(events[2], { type: 'command_output', content: '[tool error] tool: error' });
  });
});

describe('Claude session events', () => {
  it('emits mapped events and nothing for tool_progress', async () => {
    script = async function* () {
      yield { type: 'system', subtype: 'init', session_id: 's' };
      yield { type: 'tool_progress', tool_name: 'Bash' };
      yield assistant({ type: 'tool_use', id: 't', name: 'Bash', input: { command: 'pwd' } });
      yield user({ type: 'tool_result', tool_use_id: 't', content: '/tmp' });
      yield { type: 'result', subtype: 'success' };
    };
    const events: AgentEvent[] = [];
    const session = await new ClaudeProvider().createSession({ contextId: 'c', workingDirectory: '/tmp', systemPrompt: '', onEvent: e => events.push(e) });
    await session.execute('go');
    assert.deepEqual(events.map(e => [e.type, e.content, e.contextId]), [
      ['command', 'bash: {"command":"pwd"}', 'c'],
      ['command_output', '/tmp', 'c'],
      ['complete', 'Claude Code completed the task.', 'c'],
    ]);
    assert.ok(events.every(e => typeof e.id === 'string' && typeof e.timestamp === 'number'));
  });
});
