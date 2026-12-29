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

const KEY = 'sk-gateway-first';
const API_KEY_MODEL = 'anthropic/claude-sonnet-5-5';
/** The same model on a Claude Code connection. */
const modelOn = (id: string) => `claude-code-key/${id}/claude-sonnet-5-5`;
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
  name: 'Gateway',
  providerId: 'anthropic',
  authKind: 'claude-code-key' as const,
  baseURL: 'https://gateway.example.com',
  apiKey: KEY,
};

test('a Claude Code connection keeps its key encrypted and connects models through the CLI', async () => {
  const {dir, settings} = await openStore();
  const id = settings.addCredential(input, providers);
  await settings.flush();

  assert.equal(settings.model(modelOn(id))?.credentialId, id);
  const connection = settings.connection(modelOn(id))!;
  assert.equal(connection.config.baseURL, input.baseURL);
  assert.deepEqual(connection.keys, {model: KEY, claudeCode: true});
  assert.deepEqual(connection.env, {});

  const shown = settings.toPublic(catalog);
  assert.equal(shown.credentials[0]!.authKind, 'claude-code-key');
  assert.equal(shown.credentials[0]!.hasKey, true);
  assert.ok(!JSON.stringify(shown).includes(KEY));

  for (const file of ['settings.json', 'auth.json'])
    assert.ok(!readFileSync(join(dir, file), 'utf8').includes(KEY), file);
});

test('a Claude Code connection has models of its own next to an API key’s, whichever came first', async () => {
  const apiKey = {name: 'Direct', providerId: 'anthropic', apiKey: 'sk-direct'};

  for (const first of [apiKey, input]) {
    const {settings} = await openStore();
    settings.addCredential(first, providers);
    settings.addCredential(first === input ? apiKey : input, providers);
    const id = settings.credentials.find(c => c.authKind)!.id;

    const direct = settings.connection(API_KEY_MODEL)!;
    assert.deepEqual(direct.keys, {model: 'sk-direct'});
    assert.equal(direct.config.baseURL, undefined);

    const gateway = settings.connection(modelOn(id))!;
    assert.deepEqual(gateway.keys, {model: KEY, claudeCode: true});
    assert.equal(gateway.config.baseURL, input.baseURL);

    // Added by hand, a model goes to the connection it was added for, or else to the API key.
    const model = {
      kind: 'catalog' as const,
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
    };

    assert.deepEqual(
      settings.addModels([model, {...model, credentialId: id}], catalog),
      [API_KEY_MODEL, modelOn(id)],
    );
    assert.deepEqual(settings.connection(API_KEY_MODEL)!.keys, direct.keys);
    assert.deepEqual(settings.connection(modelOn(id))!.keys, gateway.keys);

    settings.removeCredential(id);
    assert.equal(settings.model(modelOn(id)), undefined);
    assert.deepEqual(settings.connection(API_KEY_MODEL)!.keys, direct.keys);
  }
});

test('two Claude Code connections each keep their models, and get names that differ', async () => {
  const {settings} = await openStore();
  const add = (host: string) =>
    settings.addCredential(
      {...input, name: '', baseURL: `https://${host}`},
      providers,
    );

  const ids = [add('one.example.com'), add('two.example.com')];

  assert.deepEqual(
    settings.credentials.map(c => c.name),
    ['Claude Code', 'Claude Code (two.example.com)'],
  );
  assert.deepEqual(
    ids.map(id => settings.connection(modelOn(id))!.config.baseURL),
    ['https://one.example.com', 'https://two.example.com'],
  );
});

test('a Claude Code connection needs a safe base URL, a key and the user’s own machine', async () => {
  const {settings} = await openStore();
  const add = (change: Partial<typeof input> & Record<string, unknown>) => () =>
    settings.addCredential({...input, ...change}, providers);

  assert.throws(add({baseURL: undefined}), /base URL/);
  assert.throws(add({baseURL: 'http://gateway.example.com'}), /https/);
  assert.throws(add({baseURL: 'http://203.0.113.10:4000'}), /https/);
  assert.throws(add({baseURL: 'https://gateway.example.com?key=1'}), /query/);
  assert.throws(add({apiKey: ''}), /API key/);
  assert.throws(add({apiKey: 'sk-ant-oat01-fake'}), /setup tokens/);
  assert.throws(add({providerId: 'openai'}), /Anthropic/);
  assert.throws(
    add({headers: {Authorization: 'Bearer sk-ant-oat01-fake'}}),
    /never sent to a custom endpoint/,
  );
  assert.equal(settings.credentials.length, 0);

  const hosted = await openStore(tempDir(), false);
  assert.throws(
    () => hosted.settings.addCredential(input, providers),
    /your own computer/,
  );
});

test('a Claude Code gateway on the local network takes plain HTTP, but isn’t shown as a local model server', async () => {
  const {settings} = await openStore();
  const baseURL = 'http://192.168.1.10:4000';
  const id = settings.addCredential({...input, baseURL}, providers);
  assert.equal(settings.connection(modelOn(id))!.config.baseURL, baseURL);

  const {credentials, models} = settings.toPublic(catalog);
  assert.equal(credentials[0]!.isLocal, undefined);
  assert.equal(models.find(m => m.id === modelOn(id))!.isLocal, undefined);

  settings.updateCredential(id, {baseURL: 'http://10.0.0.5:4000', apiKey: KEY});
  assert.equal(
    settings.connection(modelOn(id))!.config.baseURL,
    'http://10.0.0.5:4000',
  );
});

test('changing a Claude Code connection’s endpoint keeps the same rules', async () => {
  const {settings} = await openStore();
  const id = settings.addCredential(input, providers);

  assert.throws(
    () => settings.updateCredential(id, {baseURL: '', apiKey: KEY}),
    /base URL/,
  );
  assert.throws(
    () =>
      settings.updateCredential(id, {
        baseURL: 'http://gateway.example.com',
        apiKey: KEY,
      }),
    /https/,
  );
  assert.throws(
    () => settings.updateCredential(id, {baseURL: 'https://other.example.com'}),
    /Enter the key again/,
  );
  assert.throws(
    () =>
      settings.updateCredential(id, {
        headers: {Authorization: 'Bearer sk-ant-oat01-fake'},
      }),
    /never sent to a custom endpoint/,
  );
  assert.equal(settings.connection(modelOn(id))!.config.baseURL, input.baseURL);

  settings.updateCredential(id, {
    baseURL: 'https://other.example.com',
    apiKey: 'sk-gateway-second',
  });
  const {config, keys} = settings.connection(modelOn(id))!;
  assert.equal(config.baseURL, 'https://other.example.com');
  assert.deepEqual(keys, {model: 'sk-gateway-second', claudeCode: true});
});

test('a Claude Code connection isn’t used on a host other than the one it was added on', async () => {
  const {dir, settings} = await openStore();
  const id = settings.addCredential(input, providers);
  settings.addCredential(
    {name: 'OpenAI', providerId: 'openai', apiKey: 'sk-openai'},
    providers,
  );
  // Saved with the settings, as a model is once it's changed.
  settings.updateModel(modelOn(id), {contextLimit: 100_000});
  settings.update({defaultModelId: modelOn(id)});
  assert.equal(settings.modelFor(null)?.id, modelOn(id));
  assert.equal(
    settings.toPublic(catalog).credentials[0]!.otherDevice,
    undefined,
  );
  await settings.flush();

  const {settings: hosted} = await openStore(dir, false);
  assert.equal(hosted.connection(modelOn(id)), undefined);
  assert.equal(hosted.credentialProbe(id, catalog), undefined);
  const shown = hosted.toPublic(catalog).credentials[0]!;
  assert.equal(shown.hasKey, false);
  assert.equal(shown.otherDevice, true);

  // Work goes on with a model that can be called here.
  assert.equal(hosted.isModelUsable(hosted.model(modelOn(id))), false);
  assert.equal(hosted.modelFor(modelOn(id))?.providerId, 'openai');

  // Nothing saved here replaces what the connection works with on its own computer.
  for (const change of [
    {apiKey: 'sk-from-the-other-computer'},
    {baseURL: 'https://other.example.com', apiKey: KEY},
    {headers: {'X-Team': 'docs'}},
  ])
    assert.throws(
      () => hosted.updateCredential(id, change),
      /only works on the computer it was added on/,
    );
  hosted.updateCredential(id, {name: 'Office gateway'});
  await hosted.flush();

  const {settings: back} = await openStore(dir);
  assert.equal(back.credentials[0]!.name, 'Office gateway');
  assert.deepEqual(back.connection(modelOn(id))!.keys, {
    model: KEY,
    claudeCode: true,
  });
});

/** A gateway that takes any key but `sk-gateway-bad`, and a Claude Code that signs in with the key it's given. */
async function fakeSetup(t: TestContext) {
  const keys: unknown[] = [];

  const server = createServer(async (req, res) => {
    await once(req.resume(), 'end');
    keys.push(req.headers['x-api-key']);
    assert.equal(req.headers.authorization, undefined);

    if (req.headers['x-api-key'] === 'sk-gateway-bad') {
      res.writeHead(401, {'content-type': 'application/json'});
      res.end(
        '{"type":"error","error":{"type":"authentication_error","message":"Unknown key"}}',
      );

      return;
    }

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
  const cli = join(tempDir(), 'claude.mjs');
  writeFileSync(
    cli,
    `#!${process.execPath}
import {createInterface} from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('99.0.0 (Claude Code)');
  process.exit(0);
}
const frames = [];
createInterface({input: process.stdin})
  .on('line', line => frames.push(JSON.parse(line).message))
  .on('close', async () => {
    const res = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY},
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

  const {settings} = await openStore();
  const id = settings.addCredential(
    {
      ...input,
      baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    },
    providers,
  );

  return {settings, id, keys};
}

test('checking a Claude Code connection calls its endpoint through the CLI', async t => {
  const {settings, id, keys} = await fakeSetup(t);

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
  settings.updateCredential(id, {apiKey: 'sk-gateway-bad'});
  const failed = await check();
  assert.equal(failed.status, 'error');
  assert.match(failed.statusMessage!, /Unknown key/);
  assert.deepEqual(keys, [KEY, 'sk-gateway-bad']);
});

test('trying a new key for a Claude Code model goes through the CLI too', async t => {
  const {settings, id, keys} = await fakeSetup(t);
  const model = modelOn(id);
  const handlers = settingsHandlers({
    settings,
    catalog,
    threads: {invalidateAll: mock.fn()},
    broadcastSettings: mock.fn(),
  } as unknown as AppContext);

  await assert.rejects(
    async () => handlers.testModelKey(model, 'sk-gateway-bad'),
    /Unknown key/,
  );
  assert.equal(settings.connection(model)!.keys.model, KEY);

  await handlers.testModelKey(model, 'sk-gateway-new');
  assert.equal(settings.connection(model)!.keys.model, 'sk-gateway-new');
  assert.deepEqual(keys, ['sk-gateway-bad', 'sk-gateway-new']);
});
