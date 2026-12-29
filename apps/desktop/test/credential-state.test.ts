import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CredentialSummary} from '@n8n-werk/protocol/host-api/types';

// Loaded through a variable so tsconfig.node.json doesn't pull renderer aliases into its program.
const stateModule = '../src/renderer/src/features/settings/credential-state.ts';
const load = () => import(stateModule);

const credential: CredentialSummary = {
  id: 'gateway',
  name: 'Gateway',
  providerId: 'anthropic',
  providerName: 'Anthropic',
  adapter: 'anthropic',
  authKind: 'claude-code-key',
  baseURL: 'http://localhost:4000',
  isLocal: true,
  hasKey: true,
  status: 'connected',
  modelCount: 1,
};

const model = {
  credentialId: 'gateway',
  providerId: 'anthropic',
  providerName: 'Anthropic',
};

test('a connection through Claude Code is told apart from a plan, an API key and a local server', async () => {
  const {
    credentialAuthBadge,
    credentialStatus,
    modelAuthBadge,
    modelGroupLabel,
  } = await load();

  assert.equal(credentialAuthBadge(credential, [credential]), 'Claude Code');
  assert.equal(modelAuthBadge(model, [credential]), 'Claude Code');
  assert.equal(modelGroupLabel(model, [credential]), 'Claude Code');
  assert.equal(credentialStatus(credential).label, 'Connected');
});

test('several Claude Code connections are told apart by name', async () => {
  const {modelAuthBadge, modelGroupLabel} = await load();
  const both = [credential, {...credential, id: 'other', name: 'Other'}];

  assert.equal(modelAuthBadge(model, both), 'Gateway');
  assert.equal(modelGroupLabel(model, both), 'Gateway');
});

test('a connection from another computer isn’t shown as missing its key', async () => {
  const {credentialStatus} = await load();
  const elsewhere = {...credential, hasKey: false, otherDevice: true};

  assert.equal(
    credentialStatus(elsewhere).label,
    'Not available on this device',
  );
  assert.equal(
    credentialStatus({...credential, hasKey: false}).label,
    'No key',
  );
});
