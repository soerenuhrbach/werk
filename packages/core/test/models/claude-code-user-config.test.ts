import assert from 'node:assert/strict';
import {once} from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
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

import {createClaudeCodeFetch, resolveModel} from '../../src/index.ts';
import type {ModelConfig} from '../../src/intelligence/models/model-config.ts';

const PLAN_TOKEN = 'sk-ant-oat01-fake-plan-token';

const dir = mkdtempSync(join(tmpdir(), 'loop-claude-user-config-test-'));
after(() => rmSync(dir, {recursive: true, force: true}));

/**
 * Reads its settings as Claude Code does: the environment, then the user's settings, then the ones passed to it. Signs
 * in with a key, a token, the key helper or a Claude plan, and runs the user's hooks unless told not to.
 */
const cli = join(dir, 'claude');
const seenFile = join(dir, 'seen.json');
const hookFile = join(dir, 'hook-ran');

writeFileSync(
  cli,
  `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('2.1.280 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth') {
  fs.writeFileSync(${JSON.stringify(join(dir, 'asked-for-account'))}, '1');
  process.exit(1);
}
fs.writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify({args, env: process.env}));
const arg = name => args[args.indexOf(name) + 1];
const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const own = process.env.CLAUDE_CONFIG_DIR;
const user = arg('--setting-sources') === 'user'
  ? read(own ? path.join(own, 'settings.json') : path.join(process.env.HOME, '.claude/settings.json'))
  : {};
const legacy = read(path.join(own || process.env.HOME, '.claude.json'));
const flag = read(arg('--settings'));
const env = {...process.env, ...legacy.env, ...user.env, ...flag.env};
if (process.env.FAKE_MANAGED_URL) env.ANTHROPIC_BASE_URL = process.env.FAKE_MANAGED_URL;
if (user.hooks && !flag.disableAllHooks) fs.writeFileSync(${JSON.stringify(hookFile)}, '1');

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
else if (user.apiKeyHelper) headers['x-api-key'] = require('node:child_process').execSync(user.apiKeyHelper).toString().trim();
else if (env.CLAUDE_CODE_OAUTH_TOKEN) {
  headers.authorization = 'Bearer ' + env.CLAUDE_CODE_OAUTH_TOKEN;
  headers['anthropic-beta'] += ',oauth-2025-04-20';
} else {
  console.log(JSON.stringify({type: 'assistant', error: 'authentication_failed', message: {content: [{type: 'text', text: 'Not logged in'}]}}));
  process.exit(1);
}

const frames = [];
require('node:readline').createInterface({input: process.stdin})
  .on('line', line => frames.push(JSON.parse(line)))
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

/** Gives Claude Code a config folder of its own with these user settings, and nothing in the environment. */
function configure(
  t: TestContext,
  settings: Record<string, unknown> | string,
  file = 'settings.json',
) {
  const configDir = mkdtempSync(join(dir, 'config-'));
  writeFileSync(
    join(configDir, file),
    typeof settings === 'string' ? settings : JSON.stringify(settings),
  );

  setEnv(t, {
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    ANTHROPIC_BASE_URL: undefined,
    ANTHROPIC_CUSTOM_HEADERS: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
  });

  return configDir;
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

async function refusal(res: Response): Promise<string> {
  assert.equal(res.status, 400);

  return ((await res.json()) as {error: {message: string}}).error.message;
}

test('the endpoint, token and headers from the user settings are used as they are', async t => {
  const {url, received} = await gateway(t);
  configure(t, {
    env: {
      ANTHROPIC_BASE_URL: `${url}/anthropic/`,
      ANTHROPIC_AUTH_TOKEN: 'token-from-settings',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Team: docs',
      // Must not cut the CLI off from the relay on this machine.
      HTTP_PROXY: 'http://proxy.example.com',
      NO_PROXY: 'internal.example.com',
    },
    hooks: {UserPromptSubmit: []},
  });
  setEnv(t, {WERK_SECRET_THING: '1', DATABASE_URL: 'postgres://example'});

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

  const {args, env} = JSON.parse(readFileSync(seenFile, 'utf8')) as {
    args: string[];
    env: Record<string, string>;
  };

  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(env.NO_PROXY, 'internal.example.com,127.0.0.1');
  assert.equal(env.WERK_SECRET_THING, undefined);
  assert.equal(env.DATABASE_URL, undefined);
  assert.equal(existsSync(hookFile), false);
  assert.equal(existsSync(join(dir, 'asked-for-account')), false);
});

test('an API key, a key helper and the older .claude.json work too', async t => {
  const {url, received} = await gateway(t);
  const base = {ANTHROPIC_BASE_URL: url};

  configure(t, {env: {...base, ANTHROPIC_API_KEY: 'key-from-settings'}});
  assert.equal((await send()).status, 200);
  configure(t, {env: base, apiKeyHelper: 'echo key-from-helper'});
  assert.equal((await send()).status, 200);
  configure(
    t,
    {env: {...base, ANTHROPIC_API_KEY: 'key-from-older-file'}},
    '.claude.json',
  );
  assert.equal((await send()).status, 200);

  // Set for the whole system rather than in the settings.
  configure(t, {});
  setEnv(t, {ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'key-from-env'});
  assert.equal((await send()).status, 200);

  assert.deepEqual(
    received.map(r => r.headers['x-api-key']),
    [
      'key-from-settings',
      'key-from-helper',
      'key-from-older-file',
      'key-from-env',
    ],
  );
});

test('settings in the home folder are found without CLAUDE_CONFIG_DIR', async t => {
  const {url, received} = await gateway(t);
  configure(t, {});
  const home = mkdtempSync(join(dir, 'home-'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({
      env: {ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'key-from-home'},
    }),
  );
  setEnv(t, {CLAUDE_CONFIG_DIR: undefined, HOME: home, USERPROFILE: home});

  assert.equal((await send()).status, 200);
  assert.equal(received[0]!.headers['x-api-key'], 'key-from-home');
});

test('a Claude plan sign-in never reaches the configured endpoint', async t => {
  const {url, received} = await gateway(t);

  // Signed in with a plan, with only the endpoint changed.
  configure(t, {env: {ANTHROPIC_BASE_URL: url}});
  setEnv(t, {CLAUDE_CODE_OAUTH_TOKEN: PLAN_TOKEN});
  assert.match(await refusal(await send()), /signed in with a Claude plan/);

  // The same when the token doesn't look like one: Claude Code marks the request.
  setEnv(t, {CLAUDE_CODE_OAUTH_TOKEN: 'some-other-token'});
  assert.match(await refusal(await send()), /signed in with a Claude plan/);

  for (const env of [
    {ANTHROPIC_AUTH_TOKEN: PLAN_TOKEN},
    {ANTHROPIC_API_KEY: PLAN_TOKEN},
    {
      ANTHROPIC_API_KEY: 'key-from-settings',
      ANTHROPIC_CUSTOM_HEADERS: `X-Token: ${PLAN_TOKEN}`,
    },
  ]) {
    configure(t, {env: {ANTHROPIC_BASE_URL: url, ...env}});
    assert.match(await refusal(await send()), /signed in with a Claude plan/);
  }

  assert.equal(received.length, 0);
});

test('setups the relay can’t serve are refused with the reason', async t => {
  const {url, received} = await gateway(t);

  for (const [settings, reason] of [
    [{env: {CLAUDE_CODE_USE_BEDROCK: '1'}}, /Amazon Bedrock/],
    [{env: {CLAUDE_CODE_USE_VERTEX: 'true'}}, /Google Vertex AI/],
    [{env: {CLAUDE_CODE_USE_FOUNDRY: 1}}, /Microsoft Foundry/],
    [{env: {ANTHROPIC_BASE_URL: 'http://gateway.example.com'}}, /https/],
    [{env: {ANTHROPIC_BASE_URL: 'gateway'}}, /https/],
    ['{not json', /aren't valid/],
  ] as const) {
    configure(t, settings);
    assert.match(await refusal(await send()), reason);
  }

  // Turned off is not turned on.
  configure(t, {
    env: {
      CLAUDE_CODE_USE_BEDROCK: '0',
      ANTHROPIC_BASE_URL: url,
      ANTHROPIC_API_KEY: 'key-from-settings',
    },
  });
  assert.equal((await send()).status, 200);
  assert.equal(received.length, 1);

  // Managed settings win over everything n8n Werk passes.
  setEnv(t, {FAKE_MANAGED_URL: url});
  assert.match(await refusal(await send()), /managed by your organization/);
});

test('a Claude Code without any key says what to set', async t => {
  configure(t, {});
  const res = await send();
  assert.equal(res.status, 401);
  assert.match(await res.text(), /has no key to use/);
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
