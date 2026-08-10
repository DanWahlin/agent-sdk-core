import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  GrokProvider,
  buildGrokAcpArgs,
  buildGrokAcpPromptBlocks,
  createGrokEnvironment,
} from '../src/providers/grok.ts';
import {
  createPermissionAcpProcess,
  createResumeAcpProcess,
  FakeAcpProcess,
  assertAcpAttachmentBlocks,
  assertRejectsOutOfBoundaryFileAttachment,
  assertRejectsSymlinkEscapes,
  collectEvents,
  registerAbortAndExitTests,
  respondToInitializeRequest,
  runPermissionScenario,
  runResumeScenario,
} from './helpers/acp.ts';
import type { RpcMessage } from './helpers/acp.ts';

function createStartedProvider(fake: FakeAcpProcess): GrokProvider {
  return new GrokProvider({
    command: 'grok',
    model: 'grok-4.5',
    spawn: () => fake as never,
  });
}

function respondToInitialize(message: RpcMessage, process: FakeAcpProcess): boolean {
  return respondToInitializeRequest(message, process, {
    protocolVersion: 1,
    agentInfo: { name: 'grok', version: '0.2.103' },
    agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
  });
}

describe('GrokProvider ACP construction', () => {
  it('should expose Grok metadata and build the installed CLI argument shape', () => {
    const provider = new GrokProvider({ model: 'grok-code-fast-1', command: 'grok' });
    assert.equal(provider.name, 'grok');
    assert.equal(provider.displayName, 'Grok');
    assert.equal(provider.model, 'grok-code-fast-1');
    assert.deepEqual(buildGrokAcpArgs('grok-code-fast-1'), [
      'agent', '--model', 'grok-code-fast-1', 'stdio',
    ]);
  });

  it('should read command and model defaults from the injected environment', async () => {
    let spawnCall: { command: string; args: string[]; env?: NodeJS.ProcessEnv } | undefined;
    const fake = new FakeAcpProcess((message, process) => respondToInitialize(message, process));
    const provider = new GrokProvider({
      env: {
        GROK_COMMAND: '/opt/grok/bin/grok',
        GROK_MODEL: 'grok-env-model',
        GROK_HOME: '/tmp/grok',
        XAI_API_KEY: 'xai-test-key',
        API_KEY: 'unrelated-secret',
      },
      spawn: (command, args, options) => {
        spawnCall = { command, args, env: options.env };
        return fake as never;
      },
    });

    await provider.start();

    assert.equal(provider.model, 'grok-env-model');
    assert.equal(spawnCall?.command, '/opt/grok/bin/grok');
    assert.deepEqual(spawnCall?.args, ['agent', '--model', 'grok-env-model', 'stdio']);
    assert.equal(spawnCall?.env?.GROK_HOME, '/tmp/grok');
    assert.equal(spawnCall?.env?.XAI_API_KEY, 'xai-test-key');
    assert.equal(spawnCall?.env?.API_KEY, undefined);
    assert.equal(fake.messages[0].method, 'initialize');
  });

  it('should support GROK_BIN as a command compatibility alias', async () => {
    let commandSeen: string | undefined;
    const fake = new FakeAcpProcess((message, process) => respondToInitialize(message, process));
    const provider = new GrokProvider({
      env: { GROK_BIN: '/usr/local/bin/grok-custom' },
      spawn: (command) => {
        commandSeen = command;
        return fake as never;
      },
    });

    await provider.start();
    assert.equal(commandSeen, '/usr/local/bin/grok-custom');
  });

  it('should throw if createSession is called before start', async () => {
    const provider = new GrokProvider();
    await assert.rejects(
      () => provider.createSession({
        contextId: 'ctx-1',
        workingDirectory: '/tmp',
        systemPrompt: 'test',
        onEvent: () => {},
      }),
      { message: /not initialized/ },
    );
  });
});

describe('Grok ACP helpers', () => {
  it('should safely forward Grok and xAI environment variables', () => {
    const original = process.env.XAI_API_KEY;
    process.env.XAI_API_KEY = 'host-secret-that-must-not-leak';
    try {
      const env = createGrokEnvironment({
        DATABASE_URL: 'postgres://unrelated-secret',
        GROK_HOME: '/tmp/grok',
        XAI_API_KEY: 'xai-test-key',
      });

      assert.equal(env.DATABASE_URL, undefined);
      assert.equal(env.GROK_HOME, '/tmp/grok');
      assert.equal(env.XAI_API_KEY, 'xai-test-key');

      const isolated = createGrokEnvironment({ GROK_HOME: '/tmp/isolated' });
      assert.equal(isolated.XAI_API_KEY, undefined);
    } finally {
      if (original === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = original;
    }
  });

  it('should build text, image, file, and blob ACP prompt blocks', async () => {
    await assertAcpAttachmentBlocks({
      buildBlocks: buildGrokAcpPromptBlocks,
      fileName: 'grok-context.txt',
      fileContent: 'grok file context',
    });
  });

  it('should reject file attachments outside the working directory', async () => {
    await assertRejectsOutOfBoundaryFileAttachment(buildGrokAcpPromptBlocks);
  });

  it('should reject symlink attachments that escape the working directory', async () => {
    await assertRejectsSymlinkEscapes(buildGrokAcpPromptBlocks);
  });
});

describe('GrokProvider ACP sessions', () => {
  it('should create a session, execute prompts, map events, and close the session', async () => {
    let promptCount = 0;
    let closeSessionId: unknown;
    const fake = new FakeAcpProcess((message, process) => {
      if (respondToInitialize(message, process)) return;
      if (message.method === 'session/new') {
        assert.equal(message.params?.cwd, '/tmp/project');
        assert.deepEqual(message.params?.mcpServers, []);
        process.respond(message, { sessionId: 'grok-sess-123' });
        return;
      }
      if (message.method === 'session/prompt') {
        promptCount += 1;
        const prompt = message.params?.prompt as Array<{ type: string; text?: string }>;
        if (promptCount === 1) assert.ok(prompt.some(block => block.text?.includes('system prompt')));
        process.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'grok-sess-123',
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
          },
        });
        process.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'grok-sess-123',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: `tool-${promptCount}`,
              kind: 'execute',
              title: 'Run tests',
              rawInput: { command: 'npm test' },
            },
          },
        });
        process.send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'grok-sess-123',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `done-${promptCount}` } },
          },
        });
        process.respond(message, { stopReason: 'end_turn' });
        return;
      }
      if (message.method === 'session/close') {
        closeSessionId = message.params?.sessionId;
        process.respond(message, {});
      }
    });

    const provider = createStartedProvider(fake);
    await provider.start();
    const { events, onEvent } = collectEvents();
    const session = await provider.createSession({
      contextId: 'ctx-1',
      workingDirectory: '/tmp/project',
      systemPrompt: 'system prompt',
      onEvent,
    });

    const result = await session.execute('prompt');
    await session.send('follow-up');
    await session.destroy();

    assert.deepEqual(result, { status: 'complete' });
    assert.equal(session.sessionId, 'grok-sess-123');
    assert.ok(events.some(event => event.type === 'thinking' && event.content === 'thinking'));
    assert.ok(events.some(event => event.type === 'command'));
    assert.ok(events.some(event => event.type === 'output' && event.content === 'done-1'));
    assert.equal(promptCount, 2);
    assert.equal(closeSessionId, 'grok-sess-123');
  });

  it('should resume a session without duplicating the system prompt', async () => {
    const promptTexts: string[] = [];
    let resumeParams: Record<string, unknown> | undefined;
    const fake = createResumeAcpProcess({
      initialize: respondToInitialize,
      sessionId: 'grok-existing',
      promptTexts,
      captureResumeParams: params => { resumeParams = params; },
    });

    await runResumeScenario({
      provider: createStartedProvider(fake),
      sessionId: 'grok-existing',
      expectedResumeParams: {
        sessionId: 'grok-existing',
        cwd: '/tmp/project',
        mcpServers: [],
      },
      getResumeParams: () => resumeParams,
      getPromptText: () => promptTexts[0],
    });
  });

  it('should map approved permission hooks to allow_once', async () => {
    let permissionResponse: RpcMessage | undefined;
    const fake = createPermissionAcpProcess({
      initialize: respondToInitialize,
      sessionId: 'grok-permission',
      requestId: 'perm-1',
      toolCall: { toolCallId: 'tc-1', kind: 'execute', title: 'Run shell' },
      permissionOptions: [
        { kind: 'allow_always', name: 'Always', optionId: 'always' },
        { kind: 'allow_once', name: 'Once', optionId: 'once' },
      ],
      captureResponse: message => { permissionResponse = message; },
    });

    await runPermissionScenario({
      provider: createStartedProvider(fake),
      hookDecision: 'approved',
      getPermissionResponse: () => permissionResponse,
      expectedOptionId: 'once',
    });
  });

  it('should deny permission requests by default', async () => {
    let permissionResponse: RpcMessage | undefined;
    const fake = createPermissionAcpProcess({
      initialize: respondToInitialize,
      sessionId: 'grok-default-deny',
      requestId: 'perm-2',
      toolCall: { toolCallId: 'tc-2', kind: 'execute', title: 'Run shell' },
      permissionOptions: [
        { kind: 'reject_always', name: 'Never', optionId: 'never' },
        { kind: 'reject_once', name: 'No', optionId: 'no' },
      ],
      captureResponse: message => { permissionResponse = message; },
    });

    const provider = createStartedProvider(fake);
    await provider.start();
    const session = await provider.createSession({
      contextId: 'ctx-1',
      workingDirectory: '/tmp/project',
      systemPrompt: '',
      onEvent: () => {},
    });
    await session.execute('prompt');

    assert.deepEqual(permissionResponse?.result, {
      outcome: { outcome: 'selected', optionId: 'no' },
    });
  });

  registerAbortAndExitTests({
    providerLabel: 'Grok',
    createProvider: createStartedProvider,
    initialize: respondToInitialize,
  });
});
