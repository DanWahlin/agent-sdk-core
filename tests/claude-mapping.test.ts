import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapClaudeMessage } from '../src/providers/claude.ts';

const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { content } });
const user = (...content: unknown[]) => ({ type: 'user', message: { content } });

describe('mapClaudeMessage', () => {
  it('should map text and tool_use blocks without changing the given state', () => {
    const before = new Map();
    const { events, toolUses } = mapClaudeMessage(assistant(
      { type: 'text', text: 'hi' },
      { type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'ls /' } },
      { type: 'tool_use', id: 'r', name: 'Read', input: { file_path: '/a.ts' } },
      { type: 'tool_use', id: 'w', name: 'Write', input: { file_path: '/b.ts', content: 'x' } },
      { type: 'tool_use', id: 'm', name: 'mcp__server__x', input: {} },
    ), before);
    assert.equal(before.size, 0);
    assert.deepEqual(events, [
      { type: 'output', content: 'hi' },
      { type: 'command', content: 'Bash: {"command":"ls /"}', metadata: { command: 'ls /' } },
      { type: 'file_read', content: 'Read: {"file_path":"/a.ts"}', metadata: { command: 'Read', file: '/a.ts' } },
      { type: 'file_write', content: 'Write: {"file_path":"/b.ts","content":"x"}', metadata: { command: 'Write', file: '/b.ts' } },
      { type: 'command', content: 'mcp__server__x: {}', metadata: { command: 'mcp__server__x' } },
    ]);
    assert.deepEqual([...toolUses.keys()], ['b', 'r', 'w', 'm']);
    assert.deepEqual(toolUses.get('b'), { name: 'Bash', command: 'ls /' });
  });

  it('should cut long input values in the content but not in metadata', () => {
    const long = 'x'.repeat(3000);
    const { events } = mapClaudeMessage(assistant({ type: 'tool_use', id: 'b', name: 'Bash', input: { command: long } }), new Map());
    assert.equal(events[0].metadata?.command, long);
    assert.ok(events[0].content.includes(`${'x'.repeat(1999)}…`));
    assert.ok(!events[0].content.includes('x'.repeat(2000)));
  });

  it('should map Bash results to the last 50 lines and errors of any tool', () => {
    const state = new Map([['b', { name: 'Bash', command: 'seq 60' }], ['r', { name: 'Read' }], ['q', { name: 'Bash', command: 'true' }]]);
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
    assert.deepEqual(events[1], { type: 'command_output', content: '[no output]', metadata: { command: 'true' } });
    assert.deepEqual(events[2], { type: 'command_output', content: '[tool error] tool: error', metadata: { command: 'tool' } });
  });
});
