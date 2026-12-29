import assert from 'node:assert/strict';
import {once} from 'node:events';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, mock, test, type TestContext} from 'node:test';

import {listProviders, snapshotCatalog} from '@n8n-werk/core';

import type {AppContext} from '../src/app-context.ts';
import {settingsHandlers} from '../src/handlers/settings-handlers.ts';
import {startCredentialCheck} from '../src/settings-apply.ts';
import {SettingsStore} from '../src/stores/settings-store.ts';
import {testEnv} from './host-env.ts';

const MODEL = 'anthropic/claude-sonnet-5-5';
const catalog = snapshotCatalog();
const providers = listProviders(catalog);
const dirs: string[] = [];
const stores: SettingsStore[] = [];

after(async () => {
  await Promise.all(stores.map(s => s.flush()));
  for (const d of dirs) rmSync(d, {recursive: true, force: true});
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'loop-claude-code-'));
  dirs.push(dir);

  return dir;
}

async function openStore(dir = tempDir(), ownMachine = true) {
  const settings = await SettingsStore.open({...testEnv(dir), ownMachine});
  stores.push(settings);
  settings.setCatalog(catalog);

  return {dir, settings};
}

const input = {
  name: 'Claude Code',
  providerId: 'anthropic',
  authKind: 'claude-code' as const,
};

test('a Claude Code connection stores no key or endpoint and connects models through the CLI', async () => {
  const {dir, settings} = await openStore();
  const id = settings.addCredential(input, providers);
  await settings.flush();

  assert.equal(settings.model(MODEL)?.credentialId, id);
  const connection = settings.connection(MODEL)!;
  assert.equal(connection.config.baseURL, undefined);
  assert.deepEqual(connection.keys, {claudeCode: true});
  assert.deepEqual(connection.env, {});

  const [shown] = settings.toPublic(catalog).credentials;
  assert.equal(shown!.authKind, 'claude-code');
  assert.equal(shown!.hasKey, true);
  assert.equal(shown!.baseURL, undefined);

  const auth = JSON.parse(readFileSync(join(dir, 'auth.json'), 'utf8')) as {
    credentials?: Record<string, string>;
  };
  assert.equal(auth.credentials?.[id], undefined);
});

test('a Claude Code connection takes no key, endpoint or headers of its own', async () => {
  const {settings} = await openStore();
  const add = (change: Record<string, unknown>) => () =>
    settings.addCredential({...input, ...change}, providers);

  assert.throws(add({apiKey: 'sk-fake'}), /Claude Code settings/);
  assert.throws(
    add({baseURL: 'https://gateway.example.com'}),
    /Claude Code settings/,
  );
  assert.throws(add({headers: {'X-Team': 'docs'}}), /Claude Code settings/);
  assert.throws(add({providerId: 'openai'}), /Anthropic/);
  assert.equal(settings.credentials.length, 0);

  const id = settings.addCredential(input, providers);
  for (const update of [
    {apiKey: 'sk-fake'},
    {baseURL: 'https://gateway.example.com'},
    {headers: {'X-Team': 'docs'}},
  ])
    assert.throws(
      () => settings.updateCredential(id, update),
      /Claude Code settings/,
    );

  const handlers = settingsHandlers({
    settings,
    catalog,
    threads: {invalidateAll: mock.fn()},
    broadcastSettings: mock.fn(),
  } as unknown as AppContext);

  await assert.rejects(
    async () => handlers.testModelKey(MODEL, 'sk-fake'),
    /Claude Code settings/,
  );
  assert.deepEqual(settings.connection(MODEL)!.keys, {claudeCode: true});
});

test('a Claude Code connection only works on the user’s own machine it was added on', async () => {
  const {dir, settings} = await openStore();
  const id = settings.addCredential(input, providers);
  await settings.flush();

  const {settings: hosted} = await openStore(dir, false);
  assert.equal(hosted.connection(MODEL), undefined);
  assert.equal(hosted.credentialProbe(id, catalog), undefined);
  assert.equal(hosted.toPublic(catalog).credentials[0]!.hasKey, false);
  assert.throws(
    () => hosted.addCredential(input, providers),
    /your own computer/,
  );
});

test('where a Claude Code connection doesn’t work, its models aren’t picked over ones that do', async () => {
  const {dir, settings} = await openStore();
  settings.addCredential(input, providers);
  settings.addCredential(
    {name: 'OpenAI', providerId: 'openai', apiKey: 'sk-fake'},
    providers,
  );
  // With settings of its own, a model stays listed on every computer.
  settings.updateModel(MODEL, {effort: 'high'});
  assert.equal(settings.isModelUsable(settings.model(MODEL)), true);
  await settings.flush();

  const {settings: hosted} = await openStore(dir, false);
  assert.ok(hosted.model(MODEL));
  assert.equal(hosted.isModelUsable(hosted.model(MODEL)), false);
  assert.deepEqual(
    [...new Set(hosted.usableModels.map(m => m.providerId))],
    ['openai'],
  );
});

/** A Claude Code set up for a local gateway. */
async function fakeClaudeCode(t: TestContext) {
  const tokens: unknown[] = [];

  const server = createServer(async (req, res) => {
    await once(req.resume(), 'end');
    tokens.push(req.headers.authorization);
    res.writeHead(200, {'content-type': 'text/event-stream'});

    for (const event of [
      {
        type: 'message_start',
        message: {
          id: 'msg',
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
        delta: {type: 'text_delta', text: 'OK'},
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
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const dir = tempDir();
  const cli = join(dir, 'claude.mjs');
  const setupFile = join(dir, 'setup.json');

  const configure = (setup: {apiProvider?: string}) =>
    writeFileSync(setupFile, JSON.stringify(setup));

  configure({apiProvider: 'firstParty'});

  // Asked how it's set up, it answers with `setup.json`; given a prompt, it calls the relay with the key it got.
  writeFileSync(
    cli,
    `#!${process.execPath}
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('99.0.0 (Claude Code)');
  process.exit(0);
}
const asked = args.includes('--bare');
const env = asked
  ? {
      ...process.env,
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:${(server.address() as AddressInfo).port}',
      ANTHROPIC_AUTH_TOKEN: 'token-from-settings',
    }
  : process.env;
const {werk} = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers;
spawn(werk.command, werk.args, {env: {...env, ...werk.env}});
const frames = [];
createInterface({input: process.stdin})
  .on('line', line => {
    const frame = JSON.parse(line);
    if (!asked) return frames.push(frame.message);
    const response = {account: JSON.parse(readFileSync(${JSON.stringify(setupFile)}, 'utf8')), effective: {}};
    console.log(JSON.stringify({type: 'control_response', response: {request_id: frame.request_id, response}}));
  })
  .on('close', async () => {
    const res = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer ' + env.ANTHROPIC_AUTH_TOKEN},
      body: JSON.stringify({model: 'claude-sonnet-5-5', stream: true, messages: frames}),
    });
    await res.text();
    process.exit(res.ok ? 0 : 1);
  });
`,
  );
  chmodSync(cli, 0o755);

  const previous = process.env.WERK_CLAUDE_PATH;
  process.env.WERK_CLAUDE_PATH = cli;
  t.after(() => {
    server.close();

    if (previous === undefined) delete process.env.WERK_CLAUDE_PATH;
    else process.env.WERK_CLAUDE_PATH = previous;
  });

  return {tokens, configure};
}

test('checking a Claude Code connection calls the endpoint from the user settings, and says why it can’t', async t => {
  const {tokens, configure} = await fakeClaudeCode(t);
  const {settings} = await openStore();
  const id = settings.addCredential(input, providers);

  const check = async () => {
    await new Promise<void>(resolve =>
      startCredentialCheck(
        {settings, catalog, broadcastSettings: () => resolve()},
        id,
      ),
    );

    return settings.toPublic(catalog).credentials[0]!;
  };

  assert.equal((await check()).status, 'connected');
  assert.deepEqual(tokens, ['Bearer token-from-settings']);

  configure({apiProvider: 'bedrock'});
  const refused = await check();
  assert.equal(refused.status, 'error');
  assert.match(refused.statusMessage!, /set up for Amazon Bedrock/);
  assert.equal(tokens.length, 1);
});
