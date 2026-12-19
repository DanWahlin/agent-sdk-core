import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';

// Claude file attachments as native content blocks. The Claude SDK is replaced by a module mock.

const claudeQueries: any[] = [];
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    query: (args: any) => {
      claudeQueries.push(args);
      return (async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'claude-session' };
        yield { type: 'result', subtype: 'success' };
      })();
    },
  },
});

const { ClaudeProvider, buildContentBlocks } = await import('../src/providers/claude.ts');

const base = { contextId: 'ctx', workingDirectory: '/tmp/work', systemPrompt: 'sys', onEvent: (_e: AgentEvent) => {} };

describe('Claude file attachments', () => {
  const pdf = Buffer.from('%PDF-1.4 test').toString('base64');

  it('sends a PDF blob as a document block titled by its display name', () => {
    const blocks = buildContentBlocks('read it', [
      { type: 'base64_blob', data: pdf, mediaType: 'Application/PDF; charset=binary', displayName: 'spec.pdf' },
      { type: 'base64_blob', data: pdf, mediaType: 'application/pdf' },
    ]);
    assert.deepEqual(blocks, [
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf }, title: 'spec.pdf' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdf } },
      { type: 'text', text: 'read it' },
    ]);
  });

  it('skips other blobs and PDFs over 15 MB of base64', () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => { warnings.push(m); };
    try {
      const blocks = buildContentBlocks('x', [
        { type: 'base64_blob', data: 'aGk=', mediaType: 'text/plain' },
        { type: 'base64_blob', data: 'a'.repeat(15 * 1024 * 1024 + 1), mediaType: 'application/pdf' },
      ]);
      assert.deepEqual(blocks, [{ type: 'text', text: 'x' }]);
      assert.ok(warnings.some(w => w.includes('oversized PDF')));
    } finally { console.warn = warn; }
  });

  it('passes the document block to the query prompt', async () => {
    claudeQueries.length = 0;
    const session = await new ClaudeProvider().createSession(base);
    await session.execute('go', [{ type: 'base64_blob', data: pdf, mediaType: 'application/pdf', displayName: 'a.pdf' }]);
    const first = await claudeQueries[0].prompt.next();
    assert.equal(first.value.message.content[0].type, 'document');
  });
});
