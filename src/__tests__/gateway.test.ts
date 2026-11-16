import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import test from 'node:test';

// The gateway logs through `vscode`, which only exists inside the host.
const stubPath = path.join(__dirname, 'stubs', 'vscode.js');
const resolveFilename = (Module as any)._resolveFilename;
(Module as any)._resolveFilename = function (request: string, ...args: unknown[]) {
  return request === 'vscode' ? stubPath : resolveFilename.call(this, request, ...args);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { GatewayServer } = require('../gateway/server');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { isLiveGateway } = require('../gateway/probe');

const STOP_EMPTY = [
  { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [] } }], usageMetadata: { promptTokenCount: 900 } },
];
const CUT_OFF = [{ candidates: [{ content: { role: 'model', parts: [] } }] }];

/** A gateway on a free port whose upstream answers each request with the next of `replies`. */
async function gateway(...replies: unknown[][]) {
  const sent: any[] = [];
  const sessions: unknown[] = [];
  const models: string[] = [];
  const context = {
    accountId: 'account-1',
    email: 'someone@example.com',
    accessToken: 'token',
    model: { id: 'gemini-3-flash', maxInputTokens: 1_000_000, maxOutputTokens: 8192, supportsThinking: false, thinkingBudget: 0 },
  };
  const next = (params: any) => {
    sent.push(params.request);
    return replies.shift() ?? [];
  };
  const server = new GatewayServer({
    apiKey: 'key',
    catalog: { listAll: () => [{ id: 'claude-opus-4-6-thinking' }, { id: 'gemini-3-flash' }] },
    lease: {
      run: async (
        model: string,
        execute: (context: unknown) => Promise<unknown>,
        _signal: unknown,
        session: unknown,
      ) => {
        models.push(model);
        sessions.push(session);
        return execute(context);
      },
      recordUsage: async () => undefined,
    },
    client: {
      streamGenerate: async (params: any) => {
        const chunks = next(params);
        return (async function* () {
          yield* chunks;
        })();
      },
      // The unary call answers with the chunks merged, as the upstream does.
      generate: async (params: any) => next(params).at(-1) ?? {},
    },
  });
  const port = await server.start(0);

  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'key', ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text() };
  };
  return { port, sent, sessions, models, post, context, stop: () => server.stop() };
}

const MESSAGES = { model: 'gemini-3-flash', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };

test('gateway: a silent turn reaches Claude Code as a finished one, not a 502 to resend', async () => {
  // Claude Code resends a 5xx up to ten times; each resend was billed for the
  // same silence.
  const { sent, post, stop } = await gateway(STOP_EMPTY, STOP_EMPTY);
  try {
    const { status, text } = await post('/v1/messages', { ...MESSAGES, stream: true });

    assert.equal(status, 200);
    assert.equal(sent.length, 2);
    assert.match(text, /"text_delta","text":"\."/);
    assert.match(text, /"stop_reason":"end_turn"/);
    assert.match(text, /event: message_stop/);
  } finally {
    await stop();
  }
});

test('gateway: the non-streaming answer to a silent turn carries one content block', async () => {
  const { sent, post, stop } = await gateway(STOP_EMPTY, STOP_EMPTY);
  try {
    const { status, text } = await post('/v1/messages', MESSAGES);

    assert.equal(status, 200);
    assert.equal(sent.length, 2);
    const body = JSON.parse(text);
    assert.deepEqual(body.content, [{ type: 'text', text: '.' }]);
    assert.equal(body.stop_reason, 'end_turn');
  } finally {
    await stop();
  }
});

test('gateway: OpenAI clients get an empty completion for a silent turn', async () => {
  const { post, stop } = await gateway(STOP_EMPTY, STOP_EMPTY);
  try {
    const { status, text } = await post('/v1/chat/completions', {
      model: 'gemini-3-flash',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });

    assert.equal(status, 200);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await stop();
  }
});

test('gateway: a stream cut off twice is still a retryable failure', async () => {
  const { sent, post, stop } = await gateway(CUT_OFF, CUT_OFF);
  try {
    const { status } = await post('/v1/messages', { ...MESSAGES, stream: true });

    assert.equal(status, 502);
    assert.equal(sent.length, 2);
    assert.equal(sent[1], sent[0]);
  } finally {
    await stop();
  }
});

const ANSWER = [{ candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'hi' }] } }] }];

test('gateway: the conversation a client names reaches the lease', async () => {
  const { sessions, post, stop } = await gateway(ANSWER, ANSWER, ANSWER);
  try {
    // Claude Code, by header and — for versions without it — by metadata.
    await post('/v1/messages', MESSAGES, { 'x-claude-code-session-id': 'cc-1' });
    await post('/v1/messages', { ...MESSAGES, metadata: { user_id: 'user_x_session_cc-2' } });
    // Codex, by its prompt cache key.
    await post('/v1/responses', { model: 'gemini-3-flash', input: 'hi', prompt_cache_key: 'codex-1' });

    assert.deepEqual(sessions, ['gateway:cc-1', 'gateway:user_x_session_cc-2', 'gateway:codex-1']);
  } finally {
    await stop();
  }
});

test("gateway: Codex's reasoning effort sets the thinking budget", async () => {
  const { sent, post, context, stop } = await gateway(ANSWER, ANSWER, ANSWER, ANSWER, ANSWER);
  context.model = {
    id: 'gemini-3.8-flash-tiered',
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudget: 10_000,
  };
  const responses = (reasoning?: { effort: string }) =>
    post('/v1/responses', { model: 'gemini-3.8-flash-tiered', input: 'hi', reasoning });
  try {
    await responses({ effort: 'low' });
    // Below low still thinks a little: a budget of 0 would let it think freely.
    await responses({ effort: 'minimal' });
    await responses({ effort: 'none' });
    // No effort asked for: the model's full budget, as before.
    await responses();
    // Chat Completions clients name it differently.
    await post('/v1/chat/completions', {
      model: 'gemini-3.8-flash-tiered',
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'medium',
    });

    assert.deepEqual(
      sent.map((request) => request.generationConfig.thinkingConfig.thinkingBudget),
      [1024, 1024, 1024, 10_000, 4096],
    );
  } finally {
    await stop();
  }
});

test('gateway: the model is told the effort Claude Code asked for', async () => {
  const { sent, post, context, stop } = await gateway(ANSWER, ANSWER, ANSWER);
  context.model = {
    id: 'gemini-3.8-flash-tiered',
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudget: 10_000,
  };
  const ask = (extra: Record<string, unknown>) =>
    post('/v1/messages', { ...MESSAGES, model: 'gemini-3.8-flash-tiered', system: 'Be brief.', ...extra });
  try {
    // What Claude Code sends for Max: adaptive thinking, the effort as a field.
    await ask({ thinking: { type: 'adaptive' }, output_config: { effort: 'max' } });
    await ask({ thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    // No effort named: nothing to tell.
    await ask({});

    const parts = sent.map((request) => request.systemInstruction.parts.map((part: any) => part.text));
    // The client's prompt stays first, so its cached prefix is unchanged.
    assert.deepEqual(parts[0], [
      'Be brief.',
      'Reasoning effort for this request: max (thinking budget: 10000 tokens).',
    ]);
    assert.equal(parts[1][1], 'Reasoning effort for this request: low (thinking budget: 1024 tokens).');
    assert.deepEqual(parts[2], ['Be brief.']);
  } finally {
    await stop();
  }
});

test('gateway: ultracode is restated last for a Claude Code session that can run workflows', async () => {
  const { sent, post, context, stop } = await gateway(ANSWER, ANSWER, ANSWER, ANSWER);
  context.model = {
    id: 'gemini-3.8-flash-tiered',
    maxInputTokens: 1_048_576,
    maxOutputTokens: 65_536,
    supportsThinking: true,
    thinkingBudget: 10_000,
  };
  const on = {
    role: 'user',
    content: [
      { type: 'text', text: '<system-reminder>\nUltracode is on: optimize for the most exhaustive, correct answer.\n</system-reminder>' },
      { type: 'text', text: 'refactor the parser' },
    ],
  };
  const ask = (extra: Record<string, unknown>) =>
    post('/v1/messages', {
      ...MESSAGES,
      model: 'gemini-3.8-flash-tiered',
      system: 'Be brief.',
      thinking: { type: 'adaptive' },
      output_config: { effort: 'max' },
      messages: [on],
      tools: [{ name: 'Workflow' }, { name: 'Read' }],
      ...extra,
    });
  try {
    await ask({});
    // A workflow's own agents have no Workflow tool, and are never told to start one.
    await ask({ tools: [{ name: 'Read' }] });
    // The user only talking about it is not the mode being on.
    await ask({ messages: [{ role: 'user', content: 'What is ultracode?' }] });
    // Claude Code's compaction fork carries the session's tools and history, but may not call tools.
    await ask({
      messages: [
        on,
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\nSummarize the conversation.' },
      ],
    });

    const parts = sent.map((request) => request.systemInstruction.parts.map((part: any) => part.text));
    // The client's prompt stays first and the effort note second; the directive comes last.
    assert.equal(parts[0].length, 3);
    assert.equal(parts[0][0], 'Be brief.');
    assert.equal(parts[0][1], 'Reasoning effort for this request: max (thinking budget: 10000 tokens).');
    assert.match(parts[0][2], /^Ultracode is on for this session/);
    assert.deepEqual(parts[1], parts[0].slice(0, 2));
    assert.deepEqual(parts[2], parts[0].slice(0, 2));
    assert.deepEqual(parts[3], parts[0].slice(0, 2));
  } finally {
    await stop();
  }
});

test('gateway: a Claude id Claude Code picks on its own does not land on Opus', async () => {
  // Claude Code sends some background checks as `claude-opus-4-6` whatever
  // model it was wired to; the catalog used to resolve that by family to Opus.
  const { models, post, stop } = await gateway(ANSWER, ANSWER, ANSWER, ANSWER, ANSWER);
  try {
    const cli = { 'x-app': 'cli', 'user-agent': 'claude-cli/2.1.300 (external, cli)' };
    await post('/v1/messages', { ...MESSAGES, model: 'claude-opus-4-6' }, cli);
    await post('/v1/messages', { ...MESSAGES, model: 'claude-haiku-4-5-20251001' }, cli);
    // Picked on purpose: an id an account serves as-is is left alone.
    await post('/v1/messages', { ...MESSAGES, model: 'claude-opus-4-6-thinking' }, cli);
    // The model it was wired to is untouched.
    await post('/v1/messages', { ...MESSAGES, model: 'gemini-3-flash' }, cli);
    // Other clients keep what they asked for.
    await post('/v1/messages', { ...MESSAGES, model: 'claude-opus-4-6' });

    assert.deepEqual(models, [
      'claude-haiku-4-5',
      'claude-haiku-4-5',
      'claude-opus-4-6-thinking',
      'gemini-3-flash',
      'claude-opus-4-6',
    ]);
  } finally {
    await stop();
  }
});

test('gateway: Claude Code unauthenticated /api/hello warm-up probe answers 200', async () => {
  const { port, stop } = await gateway();
  try {
    const head = await fetch(`http://127.0.0.1:${port}/api/hello`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    const get = await fetch(`http://127.0.0.1:${port}/api/hello`);
    assert.equal(get.status, 200);
  } finally {
    await stop();
  }
});

test('gateway: isLiveGateway accepts a current gateway and rejects an un-reloaded older one', async () => {
  const { port, stop } = await gateway();
  const http = require('node:http');
  const stale = http.createServer((_req: unknown, res: any) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"object":"list","data":[]}');
  });
  await new Promise<void>((resolve) => stale.listen(0, '127.0.0.1', resolve));
  const stalePort = stale.address().port;

  try {
    assert.equal(await isLiveGateway(`http://127.0.0.1:${port}`, 'key'), true);
    assert.equal(await isLiveGateway(`http://127.0.0.1:${stalePort}`, 'key'), false);
  } finally {
    stale.close();
    await stop();
  }
});
