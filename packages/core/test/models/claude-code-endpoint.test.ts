import assert from 'node:assert/strict';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  type IncomingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test, type TestContext} from 'node:test';

import {generateText} from 'ai';

import {
  claudeCodeEndpointProblem,
  createClaudeCodeFetch,
  resolveModel,
} from '../../src/index.ts';
import type {ModelConfig} from '../../src/intelligence/models/model-config.ts';

const KEY = 'sk-gateway-entered-by-the-user';
const PLAN_TOKEN = 'sk-ant-oat01-fake-plan-token';

const dir = mkdtempSync(join(tmpdir(), 'loop-claude-endpoint-test-'));
after(() => rmSync(dir, {recursive: true, force: true}));

/**
 * A Claude Code that signs in with everything it can find, and always with a Claude plan too: the worst case for what
 * could reach a custom endpoint. It writes down how it was started.
 */
const cli = join(dir, 'claude');
const seenFile = join(dir, 'seen.json');

writeFileSync(
  cli,
  `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.280 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  fs.writeFileSync(${JSON.stringify(join(dir, 'asked-for-account'))}, '1');
  console.log(JSON.stringify({loggedIn: false}));
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({args, env: process.env}));
const frames = [];
require('node:readline').createInterface({input: process.stdin})
  .on('line', line => frames.push(JSON.parse(line)))
  .on('close', async () => {
    const res = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages?beta=true', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
        authorization: 'Bearer ${PLAN_TOKEN}',
        'x-api-key': process.env.ANTHROPIC_API_KEY || '',
      },
      body: JSON.stringify({
        model: args[args.indexOf('--model') + 1],
        max_tokens: 64,
        stream: true,
        messages: frames.map(f => ({role: f.message.role, content: f.message.content})),
      }),
    });
    await res.text();
    process.exit(res.ok ? 0 : 1);
  });
`,
  'utf8',
);

chmodSync(cli, 0o755);

interface Received {
  url: string;
  headers: IncomingHttpHeaders;
}

function answer(res: ServerResponse) {
  const send = (event: Record<string, unknown>) =>
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

  res.writeHead(200, {'content-type': 'text/event-stream'});
  send({
    type: 'message_start',
    message: {
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5-5',
      content: [],
      stop_reason: null,
      usage: {input_tokens: 1, output_tokens: 1},
    },
  });
  send({
    type: 'content_block_start',
    index: 0,
    content_block: {type: 'text', text: ''},
  });
  send({
    type: 'content_block_delta',
    index: 0,
    delta: {type: 'text_delta', text: 'hello'},
  });
  send({type: 'content_block_stop', index: 0});
  send({
    type: 'message_delta',
    delta: {stop_reason: 'end_turn'},
    usage: {output_tokens: 1},
  });
  send({type: 'message_stop'});
  res.end();
}

async function gateway(t: TestContext, reply = answer) {
  const received: Received[] = [];

  const server = createServer(async (req, res) => {
    await once(req.resume(), 'end');
    received.push({url: req.url ?? '', headers: req.headers});
    reply(res);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
  };
}

function setEnv(t: TestContext, vars: Record<string, string>) {
  for (const [name, value] of Object.entries(vars)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

const request = {
  method: 'POST',
  body: JSON.stringify({
    model: 'claude-sonnet-5-5',
    max_tokens: 64,
    messages: [{role: 'user', content: 'hi'}],
  }),
};

test('a custom endpoint gets the key entered for it, never a Claude sign-in', async t => {
  const {url, received} = await gateway(t);
  setEnv(t, {
    ANTHROPIC_API_KEY: 'sk-from-the-environment',
    ANTHROPIC_AUTH_TOKEN: 'token-from-the-environment',
    CLAUDE_CODE_OAUTH_TOKEN: PLAN_TOKEN,
    ANTHROPIC_CUSTOM_HEADERS: 'x-from-the-environment: 1',
    CLAUDE_CONFIG_DIR: '/home/someone/.claude',
  });

  const res = await createClaudeCodeFetch({
    command: cli,
    endpoint: {baseURL: url, apiKey: KEY, headers: {'X-Team': 'docs'}},
  })('https://api.anthropic.com/v1/messages', request);

  assert.equal(res.status, 200);
  assert.equal(received.length, 1);
  const {headers} = received[0]!;
  assert.equal(headers['x-api-key'], KEY);
  assert.equal(headers.authorization, undefined);
  assert.equal(headers['anthropic-beta'], 'claude-code-20250219');
  assert.equal(headers['x-team'], 'docs');
  assert.doesNotMatch(JSON.stringify(headers), /sk-ant-oat|environment/);

  const {args, env} = JSON.parse(readFileSync(seenFile, 'utf8')) as {
    args: string[];
    env: Record<string, string>;
  };

  // The user's own Claude Code settings and sign-in stay out of it, and no Claude account is asked for.
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.notEqual(env.CLAUDE_CONFIG_DIR, '/home/someone/.claude');
  assert.equal(existsSync(env.CLAUDE_CONFIG_DIR!), false);
  assert.equal(env.ANTHROPIC_API_KEY, KEY);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(existsSync(join(dir, 'asked-for-account')), false);
});

test('a custom endpoint may be entered with or without /v1, and under a path', async t => {
  const {url, received} = await gateway(t);

  for (const suffix of ['', '/', '/v1', '/v1/', '/anthropic', '/anthropic/v1'])
    await createClaudeCodeFetch({
      command: cli,
      endpoint: {baseURL: `${url}${suffix}`, apiKey: KEY},
    })('https://api.anthropic.com/v1/messages', request);

  assert.deepEqual(
    received.map(r => r.url),
    [
      '/v1/messages?beta=true',
      '/v1/messages?beta=true',
      '/v1/messages?beta=true',
      '/v1/messages?beta=true',
      '/anthropic/v1/messages?beta=true',
      '/anthropic/v1/messages?beta=true',
    ],
  );
});

test('a Claude sign-in entered as a key or header is refused before anything is sent', () => {
  for (const endpoint of [
    {baseURL: 'https://gateway.example.com', apiKey: PLAN_TOKEN},
    {
      baseURL: 'https://gateway.example.com',
      apiKey: KEY,
      headers: {Authorization: `Bearer ${PLAN_TOKEN}`},
    },
  ])
    assert.throws(
      () => createClaudeCodeFetch({command: cli, endpoint}),
      /never sent to a custom endpoint/,
    );
});

test('a custom endpoint must use HTTPS or be on this machine', () => {
  for (const ok of [
    'https://gateway.example.com',
    'https://gateway.example.com/v1',
    'http://localhost:4000',
    'http://127.0.0.1:4000',
    'http://[::1]:4000',
  ])
    assert.equal(claudeCodeEndpointProblem(ok), null, ok);

  for (const bad of [
    'gateway.example.com',
    'http://gateway.example.com',
    'http://192.168.1.10:4000',
    'https://user:key@gateway.example.com',
    'https://gateway.example.com?key=1',
  ]) {
    assert.ok(claudeCodeEndpointProblem(bad), bad);
    assert.throws(() =>
      createClaudeCodeFetch({endpoint: {baseURL: bad, apiKey: KEY}}),
    );
  }
});

test('a key the endpoint refuses is reported as its own 401', async t => {
  const {url, received} = await gateway(t, res => {
    res.writeHead(401, {'content-type': 'application/json'});
    res.end(
      '{"type":"error","error":{"type":"authentication_error","message":"Unknown key"}}',
    );
  });

  const res = await createClaudeCodeFetch({
    command: cli,
    endpoint: {baseURL: url, apiKey: KEY},
  })('https://api.anthropic.com/v1/messages', request);

  assert.equal(res.status, 401);
  assert.match(await res.text(), /Unknown key/);
  assert.equal(received.length, 1);
});

test('resolveModel sends a claudeCode connection through the CLI, billed as an API key', async t => {
  const {url, received} = await gateway(t);
  setEnv(t, {WERK_CLAUDE_PATH: cli});

  const config: ModelConfig = {
    id: 'anthropic/claude-sonnet-5-5',
    source: 'catalog',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    modelId: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    adapter: 'anthropic',
    baseURL: url,
    contextWindow: 200_000,
    maxOutput: 64_000,
    reasoning: null,
    effort: null,
  };

  const resolved = resolveModel(config, {model: KEY, claudeCode: true}, {});
  assert.equal(resolved.subscription, undefined);

  const {text} = await generateText({
    model: resolved.model,
    prompt: 'hi',
    maxRetries: 0,
  });

  assert.equal(text, 'hello');
  assert.equal(received.length, 1);
  assert.equal(received[0]!.headers['x-api-key'], KEY);
  assert.equal(received[0]!.headers.authorization, undefined);

  assert.throws(
    () =>
      resolveModel(
        {...config, baseURL: undefined},
        {model: KEY, claudeCode: true},
        {},
      ),
    /needs an API key and a base URL/,
  );
});
