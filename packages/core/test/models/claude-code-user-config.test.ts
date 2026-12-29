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
  request,
  type ServerResponse,
} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test, type TestContext} from 'node:test';

import {generateText} from 'ai';

import {createClaudeCodeFetch, resolveModel} from '../../src/index.ts';
import type {ModelConfig} from '../../src/intelligence/models/model-config.ts';

const PLAN_TOKEN = 'sk-ant-oat01-fake-plan-token';

const dir = mkdtempSync(join(tmpdir(), 'loop-claude-user-config-test-'));
after(() => rmSync(dir, {recursive: true, force: true}));

/**
 * Asked how it's set up, answers with what a test says the real CLI made of the user's settings (`setup.json`), as the
 * real one does. Given a prompt, signs in with what it was started with, like the real one with an empty config folder.
 */
const cli = join(dir, 'claude');
const setupFile = join(dir, 'setup.json');
const seenFile = join(dir, 'seen.json');
const promptFile = join(dir, 'got-prompt');

writeFileSync(
  cli,
  `#!${process.execPath}
const fs = require('node:fs');
const {spawn, execSync} = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.280 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  fs.writeFileSync(${JSON.stringify(join(dir, 'asked-for-account'))}, '1');
  process.exit(1);
}
const arg = name => args[args.indexOf(name) + 1];
const setup = JSON.parse(fs.readFileSync(${JSON.stringify(setupFile)}, 'utf8'));
const startServers = env => {
  for (const s of Object.values(JSON.parse(arg('--mcp-config')).mcpServers))
    if (s.command && !setup.blocksMcp) spawn(s.command, s.args, {env: {...env, ...s.env}});
};
const lines = require('node:readline').createInterface({input: process.stdin});

if (args.includes('--bare')) {
  const answers = {
    initialize: {account: {apiProvider: setup.apiProvider ?? 'firstParty'}},
    get_settings: {effective: {apiKeyHelper: setup.apiKeyHelper}},
  };
  lines.on('line', line => {
    const {request_id, request} = JSON.parse(line);
    const response = answers[request.subtype];
    console.log(JSON.stringify({type: 'control_response', response: {subtype: 'success', request_id, response}}));
  });
  startServers({...process.env, ...setup.env, ...setup.managed});
  return;
}

const flag = JSON.parse(fs.readFileSync(arg('--settings'), 'utf8'));
const env = {...process.env, ...flag.env, ...setup.managed};
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({args, env}));
startServers(env);

const headers = {
  'content-type': 'application/json',
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'claude-code-20250219',
};
for (const line of (env.ANTHROPIC_CUSTOM_HEADERS || '').split('\\n').filter(Boolean)) {
  const at = line.indexOf(':');
  headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
}
if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = 'Bearer ' + env.ANTHROPIC_AUTH_TOKEN;
else if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
else if (flag.apiKeyHelper) headers['x-api-key'] = execSync(flag.apiKeyHelper).toString().trim();
if (setup.signsInWithPlan) headers['anthropic-beta'] += ',oauth-2025-04-20';

const frames = [];
lines
  .on('line', line => {
    fs.writeFileSync(${JSON.stringify(promptFile)}, '1');
    frames.push(JSON.parse(line));
  })
  .on('close', async () => {
    const res = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages?beta=true', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: arg('--model'),
        stream: true,
        messages: frames.map(f => ({role: f.message.role, content: f.message.content})),
        ...JSON.parse(env.CLAUDE_CODE_EXTRA_BODY),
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
  res.writeHead(200, {'content-type': 'text/event-stream'});

  for (const event of [
    {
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
    },
    {
      type: 'content_block_start',
      index: 0,
      content_block: {type: 'text', text: ''},
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: {type: 'text_delta', text: 'hello'},
    },
    {type: 'content_block_stop', index: 0},
    {
      type: 'message_delta',
      delta: {stop_reason: 'end_turn'},
      usage: {output_tokens: 1},
    },
    {type: 'message_stop'},
  ])
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);

  res.end();
}

async function gateway(t: TestContext) {
  const received: Received[] = [];

  const server = createServer(async (req, res) => {
    await once(req.resume(), 'end');
    received.push({url: req.url ?? '', headers: req.headers});
    answer(res);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    received,
  };
}

function setEnv(t: TestContext, vars: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(vars)) {
    const previous = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;

    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
}

interface Setup {
  /** The environment Claude Code runs in once its settings are applied. */
  env?: Record<string, string>;
  /** What an organization's settings change in it, whatever it's started with. */
  managed?: Record<string, string>;
  apiKeyHelper?: string;
  apiProvider?: string;
  blocksMcp?: boolean;
  signsInWithPlan?: boolean;
}

/** Says what Claude Code is set up as, with nothing in this process's environment. */
function configure(t: TestContext, setup: Setup) {
  writeFileSync(setupFile, JSON.stringify(setup));
  rmSync(promptFile, {force: true});

  setEnv(t, {
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    ANTHROPIC_BASE_URL: undefined,
    ANTHROPIC_CUSTOM_HEADERS: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    HTTP_PROXY: undefined,
    HTTPS_PROXY: undefined,
    ALL_PROXY: undefined,
    NO_PROXY: undefined,
  });
}

const send = () =>
  createClaudeCodeFetch({command: cli, userConfig: true})(
    'https://api.anthropic.com/v1/messages',
    {
      method: 'POST',
      body: JSON.stringify({
        model: 'claude-sonnet-5-5',
        max_tokens: 64,
        messages: [{role: 'user', content: 'hi'}],
      }),
    },
  );

async function refusal(setup: Setup, t: TestContext): Promise<string> {
  configure(t, setup);
  const res = await send();
  assert.equal(res.status, 400);

  return ((await res.json()) as {error: {message: string}}).error.message;
}

test('the endpoint, token and headers Claude Code is set up with are used as they are', async t => {
  const {url, received} = await gateway(t);
  configure(t, {
    env: {
      ANTHROPIC_BASE_URL: `${url}/anthropic/`,
      ANTHROPIC_AUTH_TOKEN: 'token-from-settings',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Team: docs',
    },
  });

  const res = await send();
  assert.equal(res.status, 200);
  const {content} = (await res.json()) as {content: {text: string}[]};
  assert.equal(content[0]!.text, 'hello');

  assert.equal(received.length, 1);
  assert.equal(received[0]!.url, '/anthropic/v1/messages?beta=true');
  assert.equal(
    received[0]!.headers.authorization,
    'Bearer token-from-settings',
  );
  assert.equal(received[0]!.headers['x-team'], 'docs');
  assert.equal(existsSync(join(dir, 'asked-for-account')), false);
});

test('an API key and a key helper work too', async t => {
  const {url, received} = await gateway(t);

  for (const setup of <Setup[]>[
    {env: {ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'key-from-settings'}},
    {env: {ANTHROPIC_BASE_URL: url}, apiKeyHelper: 'echo key-from-helper'},
  ]) {
    configure(t, setup);
    assert.equal((await send()).status, 200);
  }

  assert.deepEqual(
    received.map(r => r.headers['x-api-key']),
    ['key-from-settings', 'key-from-helper'],
  );
});

test('nothing else of the user’s Claude Code setup changes a request', async t => {
  const {url} = await gateway(t);
  configure(t, {
    env: {
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'key-from-settings',
      ANTHROPIC_MODEL: 'claude-haiku-5-5',
      CLAUDE_CODE_EFFORT_LEVEL: 'low',
      MAX_THINKING_TOKENS: '0',
      NO_PROXY: 'internal.example.com',
      // For a key helper.
      VAULT_TOKEN: 'fake-vault-token',
    },
  });
  setEnv(t, {WERK_SECRET_THING: '1', DATABASE_URL: 'postgres://example'});
  assert.equal((await send()).status, 200);

  const {args, env} = JSON.parse(readFileSync(seenFile, 'utf8')) as {
    args: string[];
    env: Record<string, string>;
  };

  // No settings files are read, nor a Claude plan stored next to them.
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(env.CLAUDE_CONFIG_DIR);
  assert.equal(existsSync(env.CLAUDE_CONFIG_DIR), false);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.equal(env.MAX_THINKING_TOKENS, undefined);
  assert.equal(env.NO_PROXY, 'internal.example.com,127.0.0.1');
  assert.equal(env.VAULT_TOKEN, 'fake-vault-token');
  assert.equal(env.WERK_SECRET_THING, undefined);
  assert.equal(env.DATABASE_URL, undefined);
});

test('a Claude plan sign-in never reaches the configured endpoint', async t => {
  const {url, received} = await gateway(t);
  const base = {ANTHROPIC_BASE_URL: url};

  // Signed in with a plan, with only the endpoint changed: the CLI isn't even given a prompt.
  assert.match(
    await refusal({env: {...base, CLAUDE_CODE_OAUTH_TOKEN: PLAN_TOKEN}}, t),
    /has no key/,
  );
  assert.equal(existsSync(promptFile), false);

  for (const setup of [
    {env: {...base, ANTHROPIC_AUTH_TOKEN: PLAN_TOKEN}},
    {env: {...base, ANTHROPIC_API_KEY: PLAN_TOKEN}},
    {
      env: {
        ...base,
        ANTHROPIC_API_KEY: 'key-from-settings',
        ANTHROPIC_CUSTOM_HEADERS: `X-Token: ${PLAN_TOKEN}`,
      },
    },
    // The token doesn't look like one, but Claude Code marks the request.
    {env: {...base, ANTHROPIC_API_KEY: 'k'}, signsInWithPlan: true},
  ])
    assert.match(await refusal(setup, t), /signed in with a Claude plan/);

  assert.equal(received.length, 0);
});

test('settings an organization manages can’t take the key and the message past the relay', async t => {
  const {url} = await gateway(t);
  const other = await gateway(t);
  const env = {
    ANTHROPIC_BASE_URL: url,
    ANTHROPIC_API_KEY: 'key-from-settings',
  };

  // The answer to how it's set up can be outdated, so what counts is the process that would get the message.
  for (const managed of [
    {ANTHROPIC_BASE_URL: other.url},
    {CLAUDE_CODE_USE_VERTEX: '1'},
    {ANTHROPIC_UNIX_SOCKET: '/tmp/other.sock'},
  ] as Record<string, string>[]) {
    assert.match(
      await refusal({env, managed}, t),
      /managed by your organization point/,
    );
    assert.equal(existsSync(promptFile), false);
  }

  assert.match(
    await refusal(
      {env, managed: {HTTP_PROXY: other.url, no_proxy: 'x', NO_PROXY: 'x'}},
      t,
    ),
    /managed by your organization send/,
  );
  assert.equal(existsSync(promptFile), false);
  assert.equal(other.received.length, 0);
});

test('a gateway’s key isn’t sent to Anthropic when no endpoint is set', async t => {
  assert.match(
    await refusal({env: {}, apiKeyHelper: 'echo token-for-a-gateway'}, t),
    /name no endpoint/,
  );
  assert.match(
    await refusal({env: {ANTHROPIC_AUTH_TOKEN: 'token-for-a-gateway'}}, t),
    /name no endpoint/,
  );
});

test('the endpoint is reached through the proxy set for Claude Code', async t => {
  const {url, received} = await gateway(t);
  const proxied: string[] = [];

  const proxy = createServer((req, res) => {
    proxied.push(req.url ?? '');
    const {method, headers} = req;
    req.pipe(
      request(req.url!, {method, headers}, reply => {
        res.writeHead(reply.statusCode!, reply.headers);
        reply.pipe(res);
      }),
    );
  });

  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());

  configure(t, {
    env: {
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'key-from-settings',
      HTTPS_PROXY: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    },
  });
  assert.equal((await send()).status, 200);
  assert.deepEqual(proxied, [`${url}/v1/messages?beta=true`]);
  assert.equal(received[0]!.headers['x-api-key'], 'key-from-settings');
});

test('setups that can’t be used are refused with the reason', async t => {
  const key = {ANTHROPIC_API_KEY: 'key-from-settings'};
  const at = (url: string) => ({env: {...key, ANTHROPIC_BASE_URL: url}});

  for (const [setup, reason] of [
    [{env: key, apiProvider: 'bedrock'}, /Amazon Bedrock/],
    [{env: key, apiProvider: 'anthropicGoogleCloud'}, /Google Cloud/],
    [{env: key, apiProvider: 'something-new'}, /another provider/],
    [at('http://192.168.1.10:4000'), /over the network unencrypted/],
    [at('gateway'), /must start with https/],
    [
      {env: {...key, NODE_EXTRA_CA_CERTS: '/no/such/file'}},
      /NODE_EXTRA_CA_CERTS/,
    ],
    [{env: {}}, /has no key/],
    [{env: key, blocksMcp: true}, /MCP allowlist/],
  ] as const)
    assert.match(await refusal(setup, t), reason);

  const withPassword = await refusal(
    at('https://me:pass@gateway.example.com'),
    t,
  );
  assert.match(withPassword, /user name or password/);
  assert.doesNotMatch(withPassword, /me:pass/);
});

test('resolveModel sends a claudeCode connection through the CLI, billed as an API key', async t => {
  const {url, received} = await gateway(t);
  configure(t, {
    env: {ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'key-from-settings'},
  });
  setEnv(t, {WERK_CLAUDE_PATH: cli});

  const config: ModelConfig = {
    id: 'anthropic/claude-sonnet-5-5',
    source: 'catalog',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    modelId: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    adapter: 'anthropic',
    contextWindow: 200_000,
    maxOutput: 64_000,
    reasoning: null,
    effort: null,
  };

  const resolved = resolveModel(config, {claudeCode: true}, {});
  assert.equal(resolved.subscription, undefined);

  const {text} = await generateText({
    model: resolved.model,
    prompt: 'hi',
    maxRetries: 0,
  });

  assert.equal(text, 'hello');
  assert.equal(received[0]!.headers['x-api-key'], 'key-from-settings');
});
