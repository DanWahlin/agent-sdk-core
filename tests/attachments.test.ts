import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentEvent } from '../src/types/events.ts';
import type { AgentAttachment } from '../src/types/providers.ts';
import { MAX_ATTACHMENT_SIZE, MAX_PDF_ATTACHMENT_SIZE } from '../src/providers/validation.ts';

// ── Shared fixtures ──

const TINY_PNG_B64 = Buffer.from('fake-png-data-for-test').toString('base64');
const TINY_JPEG_B64 = Buffer.from('fake-jpeg-data-for-test').toString('base64');

function makeImageAttachment(overrides?: Partial<AgentAttachment>): AgentAttachment {
  return {
    type: 'base64_image',
    data: TINY_PNG_B64,
    mediaType: 'image/png',
    displayName: 'screenshot.png',
    ...overrides,
  };
}

function collectEvents(): { events: AgentEvent[]; onEvent: (e: AgentEvent) => void } {
  const events: AgentEvent[] = [];
  return { events, onEvent: (e: AgentEvent) => events.push(e) };
}

// ══════════════════════════════════════════════════════════════════════
// 1. COPILOT PROVIDER — native blob attachments
// ══════════════════════════════════════════════════════════════════════

describe('CopilotProvider image attachments', () => {
  let sendAndWaitCalls: Array<{ prompt: string; attachments?: unknown[] }>;
  let provider: InstanceType<typeof import('../src/providers/copilot.ts').CopilotProvider>;

  beforeEach(async () => {
    sendAndWaitCalls = [];

    const mockSession = {
      sessionId: 'mock-copilot-session',
      on: (_cb: unknown) => () => {},
      sendAndWait: async (options: any, _timeout?: number) => {
        sendAndWaitCalls.push(options);
        return undefined;
      },
      abort: async () => {},
      disconnect: async () => {},
      destroy: async () => {},
    };

    const mockClient = {
      createSession: async () => mockSession,
      resumeSession: async () => mockSession,
      start: async () => {},
      stop: async () => [],
    };

    const { CopilotProvider } = await import('../src/providers/copilot.ts');
    provider = new CopilotProvider();
    (provider as any).client = mockClient;
  });

  async function capturePermissionHandler(
    permissionDecision: 'approved' | 'denied-by-rules',
  ): Promise<(req: { kind: string }) => unknown> {
    let permissionHandler: ((req: { kind: string }) => unknown) | undefined;
    (provider as any).client = {
      createSession: async (config: any) => {
        permissionHandler = config.onPermissionRequest;
        return {
          sessionId: 'mock-copilot-session',
          on: (_cb: unknown) => () => {},
          sendAndWait: async () => undefined,
          abort: async () => {},
          disconnect: async () => {},
          destroy: async () => {},
        };
      },
    };

    await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent: () => {},
      hooks: {
        onPermissionRequest: () => ({ kind: permissionDecision }),
      },
    });

    assert.ok(permissionHandler);
    return permissionHandler;
  }

  it('should send base64_image as a native blob attachment on execute()', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('describe this', [makeImageAttachment()]);

    assert.equal(sendAndWaitCalls.length, 1);
    const call = sendAndWaitCalls[0];
    assert.ok(call.attachments, 'should have attachments');
    assert.equal(call.attachments!.length, 1);
    const att = call.attachments![0] as any;
    assert.equal(att.type, 'blob');
    assert.equal(att.data, TINY_PNG_B64);
    assert.equal(att.mimeType, 'image/png');
    assert.equal(att.displayName, 'screenshot.png');
    await session.destroy();
  });

  it('should send base64_image as a native blob attachment on send()', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('initial message');
    await session.send('follow-up with image', [makeImageAttachment({ mediaType: 'image/jpeg', displayName: 'photo.jpg' })]);

    assert.equal(sendAndWaitCalls.length, 2);
    const sendCall = sendAndWaitCalls[1];
    assert.ok(sendCall.attachments);
    assert.equal(sendCall.attachments!.length, 1);
    const att = sendCall.attachments![0] as any;
    assert.equal(att.type, 'blob');
    assert.equal(att.mimeType, 'image/jpeg');
    assert.equal(att.displayName, 'photo.jpg');
    await session.destroy();
  });

  it('should merge config-level and per-call attachments on execute()', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
      attachments: [{ type: 'file', path: '/tmp/context.txt', displayName: 'context' }],
    });

    await session.execute('describe both', [makeImageAttachment()]);

    const call = sendAndWaitCalls[0];
    assert.equal(call.attachments!.length, 2, 'should have config + per-call attachments');
    assert.equal((call.attachments![0] as any).path, '/tmp/context.txt');
    assert.equal((call.attachments![1] as any).type, 'blob');
    await session.destroy();
  });

  it('should support inline binary blob attachments', async () => {
    const { onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('inspect this pdf', [{
      type: 'base64_blob',
      data: Buffer.from('%PDF-test').toString('base64'),
      mediaType: 'application/pdf',
      displayName: 'spec.pdf',
    }]);

    const att = sendAndWaitCalls[0].attachments![0] as any;
    assert.equal(att.type, 'blob');
    assert.equal(att.mimeType, 'application/pdf');
    assert.equal(att.displayName, 'spec.pdf');
    await session.destroy();
  });

  it('should pass local_image as file attachment', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('check this', [{ type: 'local_image', path: '/tmp/photo.png', displayName: 'local' }]);

    const att = sendAndWaitCalls[0].attachments![0] as any;
    assert.equal(att.type, 'file');
    assert.equal(att.path, '/tmp/photo.png');
    assert.equal(att.displayName, 'local');
    await session.destroy();
  });

  it('should reject base64_image with invalid MIME type', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('test', [makeImageAttachment({ mediaType: 'application/pdf' })]);

    const call = sendAndWaitCalls[0];
    assert.equal(call.attachments, undefined, 'rejected attachment should not be passed');
    await session.destroy();
  });

  it('should reject attachment outside working directory', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp/project',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('test', [{ type: 'file', path: '/etc/passwd' }]);

    const call = sendAndWaitCalls[0];
    assert.equal(call.attachments, undefined, 'out-of-boundary file should be rejected');
    await session.destroy();
  });

  it('should send no attachments when called without them (backwards compat)', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('plain text prompt');

    const call = sendAndWaitCalls[0];
    assert.equal(call.attachments, undefined);
    await session.destroy();
  });

  it('should return a failed result when sendAndWait throws with blob attachments', async () => {
    const throwingSession = {
      sessionId: 'mock-throw',
      on: (_cb: unknown) => () => {},
      sendAndWait: async (_options: any) => { throw new Error('SDK crashed'); },
      abort: async () => {},
      disconnect: async () => {},
      destroy: async () => {},
    };
    (provider as any).client = {
      createSession: async () => throwingSession,
    };

    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    const result = await session.execute('test', [makeImageAttachment()]);
    assert.equal(result.status, 'failed');
    await session.destroy();
  });

  it('should map legacy approved permission hooks to Copilot SDK approve-once decisions', async () => {
    const permissionHandler = await capturePermissionHandler('approved');
    assert.deepEqual(permissionHandler({ kind: 'shell' }), { kind: 'approve-once' });
  });

  it('should map legacy denied permission hooks to Copilot SDK reject decisions', async () => {
    const permissionHandler = await capturePermissionHandler('denied-by-rules');
    assert.deepEqual(permissionHandler({ kind: 'shell' }), { kind: 'reject' });
  });
});

// ══════════════════════════════════════════════════════════════════════
// 2. CLAUDE PROVIDER — base64_image → image content blocks
// ══════════════════════════════════════════════════════════════════════

describe('ClaudeProvider image attachments', () => {
  let buildContentBlocks: typeof import('../src/providers/claude.ts').buildContentBlocks;

  beforeEach(async () => {
    const mod = await import('../src/providers/claude.ts');
    buildContentBlocks = mod.buildContentBlocks;
  });

  it('should include image content block for base64_image', () => {
    const blocks = buildContentBlocks('describe this image', [makeImageAttachment()]);

    const imageBlock = blocks.find((b: any) => b.type === 'image');
    assert.ok(imageBlock, 'should have an image content block');
    assert.equal((imageBlock as any).source.type, 'base64');
    assert.equal((imageBlock as any).source.media_type, 'image/png');
    assert.equal((imageBlock as any).source.data, TINY_PNG_B64);

    const textBlock = blocks.find((b: any) => b.type === 'text' && b.text === 'describe this image');
    assert.ok(textBlock, 'should have the prompt text block');
  });

  it('should include displayName label before image block', () => {
    const blocks = buildContentBlocks('check', [makeImageAttachment({ displayName: 'My Screenshot' })]);

    const labelBlock = blocks.find((b: any) => b.type === 'text' && b.text === '[My Screenshot]');
    assert.ok(labelBlock, 'should have display name label');

    // Label should come before image
    const labelIdx = blocks.indexOf(labelBlock!);
    const imageIdx = blocks.findIndex((b: any) => b.type === 'image');
    assert.ok(labelIdx < imageIdx, 'label should precede image block');
  });

  it('should handle multiple image attachments', () => {
    const blocks = buildContentBlocks('describe both', [
      makeImageAttachment({ displayName: 'first.png' }),
      makeImageAttachment({ mediaType: 'image/jpeg', displayName: 'second.jpg' }),
    ]);

    const imageBlocks = blocks.filter((b: any) => b.type === 'image');
    assert.equal(imageBlocks.length, 2, 'should have two image blocks');
    assert.equal((imageBlocks[0] as any).source.media_type, 'image/png');
    assert.equal((imageBlocks[1] as any).source.media_type, 'image/jpeg');
  });

  it('should normalize image/jpg to image/jpeg for Claude SDK compatibility', () => {
    const blocks = buildContentBlocks('describe jpg', [makeImageAttachment({ mediaType: 'image/jpg' })]);

    const imageBlock = blocks.find((b: any) => b.type === 'image');
    assert.ok(imageBlock, 'image/jpg should be accepted as a JPEG alias');
    assert.equal((imageBlock as any).source.media_type, 'image/jpeg');
  });

  it('should reject base64_image with invalid MIME type', () => {
    const blocks = buildContentBlocks('test', [makeImageAttachment({ mediaType: 'text/html' })]);

    const imageBlock = blocks.find((b: any) => b.type === 'image');
    assert.equal(imageBlock, undefined, 'invalid MIME type should be rejected');
    // Should only have the prompt text
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'text');
  });

  it('should skip base64_image without data', () => {
    const blocks = buildContentBlocks('test', [makeImageAttachment({ data: undefined })]);

    const imageBlock = blocks.find((b: any) => b.type === 'image');
    assert.equal(imageBlock, undefined, 'attachment without data should be skipped');
  });

  it('should produce only text block without attachments (backwards compat)', () => {
    const blocks = buildContentBlocks('plain prompt');

    assert.equal(blocks.length, 1, 'should only have text block');
    assert.equal(blocks[0].type, 'text');
    assert.equal((blocks[0] as any).text, 'plain prompt');
  });

  it('should produce only text block with empty attachments array', () => {
    const blocks = buildContentBlocks('plain prompt', []);

    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'text');
  });
});

describe('ClaudeProvider document attachments', () => {
  let buildContentBlocks: typeof import('../src/providers/claude.ts').buildContentBlocks;
  const pdf = Buffer.from('%PDF-1.4 test').toString('base64');

  beforeEach(async () => {
    const mod = await import('../src/providers/claude.ts');
    buildContentBlocks = mod.buildContentBlocks;
  });

  it('should include document content block for application/pdf base64_blob', () => {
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

  it('should include plain-text document blocks for text, CSV, and Markdown blobs', () => {
    const encode = (text: string) => Buffer.from(text, 'utf8').toString('base64');
    const blocks = buildContentBlocks('read them', [
      { type: 'base64_blob', data: encode('olá'), mediaType: 'text/plain; charset=utf-8', displayName: 'notes.txt' },
      { type: 'base64_blob', data: encode('a,b\n1,2'), mediaType: 'text/csv' },
      { type: 'base64_blob', data: encode('# Title'), mediaType: 'Text/Markdown', displayName: 'README.md' },
    ]);

    assert.deepEqual(blocks, [
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'olá' }, title: 'notes.txt' },
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: 'a,b\n1,2' } },
      { type: 'document', source: { type: 'text', media_type: 'text/plain', data: '# Title' }, title: 'README.md' },
      { type: 'text', text: 'read them' },
    ]);
  });

  it('should skip blobs with no Claude document source', () => {
    const blocks = buildContentBlocks('x', [
      { type: 'base64_blob', data: 'aGk=', mediaType: 'application/octet-stream' },
      { type: 'base64_blob', data: 'aGk=', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    ]);

    assert.deepEqual(blocks, [{ type: 'text', text: 'x' }]);
  });

  it('should accept PDFs above the shared limit up to the PDF limit', () => {
    const large = 'A'.repeat(MAX_ATTACHMENT_SIZE + 1);
    const blocks = buildContentBlocks('x', [{ type: 'base64_blob', data: large, mediaType: 'application/pdf' }]);

    assert.equal(blocks[0].type, 'document');
  });

  it('should reject oversized text documents', () => {
    const oversized = 'A'.repeat(MAX_ATTACHMENT_SIZE + 1);
    const blocks = buildContentBlocks('x', [{ type: 'base64_blob', data: oversized, mediaType: 'text/plain' }]);

    assert.deepEqual(blocks, [{ type: 'text', text: 'x' }]);
  });

  it('should reject oversized PDF attachments', () => {
    const oversized = 'A'.repeat(MAX_PDF_ATTACHMENT_SIZE + 1);
    const blocks = buildContentBlocks('x', [{ type: 'base64_blob', data: oversized, mediaType: 'application/pdf' }]);

    assert.deepEqual(blocks, [{ type: 'text', text: 'x' }]);
  });
});

// ══════════════════════════════════════════════════════════════════════
// 3. CODEX PROVIDER — base64_image → temp file → local_image input
// ══════════════════════════════════════════════════════════════════════

describe('CodexProvider image attachments', () => {
  let runStreamedCalls: any[];
  let provider: InstanceType<typeof import('../src/providers/codex.ts').CodexProvider>;

  beforeEach(async () => {
    runStreamedCalls = [];

    const mockThread = {
      id: 'mock-codex-thread',
      runStreamed: async (input: any) => {
        runStreamedCalls.push(input);
        return {
          events: (async function* () {
            yield { type: 'completed', response: { output: [] } };
          })(),
        };
      },
    };

    const mockCodex = {
      startThread: () => mockThread,
      resumeThread: () => mockThread,
    };

    const { CodexProvider } = await import('../src/providers/codex.ts');
    provider = new CodexProvider();
    (provider as any).codex = mockCodex;
  });

  it('should convert base64_image to local_image temp file on execute()', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('describe this', [makeImageAttachment()]);

    assert.equal(runStreamedCalls.length, 1);
    const input = runStreamedCalls[0];
    const imageInput = input.find((i: any) => i.type === 'local_image');
    assert.ok(imageInput, 'should have a local_image input');
    assert.ok(imageInput.path.includes('agent-sdk-'), 'should be a temp file path');
    assert.ok(imageInput.path.endsWith('.png'));

    // Check displayName label is included
    const labelInput = input.find((i: any) => i.type === 'text' && i.text === '[screenshot.png]');
    assert.ok(labelInput, 'should include displayName label');

    // Text prompt should be last
    const textInput = input[input.length - 1];
    assert.equal(textInput.type, 'text');
    assert.ok(textInput.text.includes('describe this'));
    await session.destroy();
  });

  it('should pass attachments on send() follow-up', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('first');
    runStreamedCalls = [];

    await session.send('follow-up', [makeImageAttachment({ displayName: 'new-image.png' })]);

    assert.equal(runStreamedCalls.length, 1);
    const input = runStreamedCalls[0];
    const imageInput = input.find((i: any) => i.type === 'local_image');
    assert.ok(imageInput, 'send() should include image attachment');
    await session.destroy();
  });

  it('should pass local_image directly when path is within boundary', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('check', [{ type: 'local_image', path: '/tmp/existing.png', displayName: 'existing' }]);

    const input = runStreamedCalls[0];
    const imageInput = input.find((i: any) => i.type === 'local_image');
    assert.ok(imageInput);
    assert.equal(imageInput.path, '/tmp/existing.png', 'should use original path directly');
    await session.destroy();
  });

  it('should reject local_image outside working directory', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp/project',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('test', [{ type: 'local_image', path: '/etc/shadow' }]);

    const input = runStreamedCalls[0];
    const imageInput = input.find((i: any) => i.type === 'local_image');
    assert.equal(imageInput, undefined, 'out-of-boundary path should be rejected');
    await session.destroy();
  });

  it('should work without attachments (backwards compat)', async () => {
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'test-ctx',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent,
    });

    await session.execute('plain prompt');

    const input = runStreamedCalls[0];
    assert.equal(input.length, 1, 'should only have text input');
    assert.equal(input[0].type, 'text');
    await session.destroy();
  });
});

// ══════════════════════════════════════════════════════════════════════
// 4. OPENCODE PROVIDER — warns and ignores attachments
// ══════════════════════════════════════════════════════════════════════

describe('OpenCodeProvider image attachments', () => {
  async function createOpenCodeSession() {
    const prompts: unknown[] = [];
    const { OpenCodeProvider } = await import('../src/providers/opencode.ts');
    const provider = new OpenCodeProvider({ model: 'anthropic/claude-sonnet-4-20250514' });
    (provider as any).client = {
      session: {
        create: async () => ({ data: { id: 'opencode-session' } }),
        prompt: async (params: unknown) => {
          prompts.push(params);
          return { data: { parts: [] } };
        },
        delete: async () => ({}),
      },
      event: {
        subscribe: async () => { throw new Error('SSE disabled for attachment test'); },
      },
    };
    const session = await provider.createSession({
      contextId: 'opencode-attachments',
      workingDirectory: '/tmp',
      systemPrompt: 'test',
      onEvent: () => {},
    });
    return { session, prompts };
  }

  it('should warn and ignore attachments passed to execute()', async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: string) => { warnings.push(msg); };
    try {
      const { session, prompts } = await createOpenCodeSession();
      const result = await session.execute('plain prompt', [makeImageAttachment()]);
      await session.destroy();

      assert.equal(result.status, 'complete');
      assert.ok(warnings.some(warning => warning.includes('attachments are not supported by OpenCode')));
      assert.equal(prompts.length, 1);
      assert.deepEqual((prompts[0] as any).body.parts, [{ type: 'text', text: 'plain prompt' }]);
    } finally {
      console.warn = origWarn;
    }
  });

  it('should warn and ignore attachments passed to send()', async () => {
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (msg: string) => { warnings.push(msg); };
    try {
      const { session, prompts } = await createOpenCodeSession();
      await session.send('follow up', [makeImageAttachment()]);
      await session.destroy();

      assert.ok(warnings.some(warning => warning.includes('attachments are not supported by OpenCode')));
      assert.equal(prompts.length, 1);
      assert.deepEqual((prompts[0] as any).body.parts, [{ type: 'text', text: 'follow up' }]);
    } finally {
      console.warn = origWarn;
    }
  });
});
