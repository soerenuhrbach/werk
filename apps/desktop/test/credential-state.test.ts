import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CredentialSummary} from '@n8n-werk/protocol/host-api/types';

// Loaded through a variable so tsconfig.node.json doesn't pull renderer aliases into its program.
const stateModule = '../src/renderer/src/features/settings/credential-state.ts';
const load = () => import(stateModule);

const credential: CredentialSummary = {
  id: 'claude-code',
  name: 'Claude Code',
  providerId: 'anthropic',
  providerName: 'Anthropic',
  adapter: 'anthropic',
  authKind: 'claude-code',
  hasKey: true,
  status: 'connected',
  modelCount: 1,
};

const model = {
  credentialId: 'claude-code',
  providerId: 'anthropic',
  providerName: 'Anthropic',
};

test('a connection through Claude Code is told apart from a plan and an API key', async () => {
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

test('a connection through Claude Code on another computer asks for no key', async () => {
  const {credentialStatus} = await load();

  assert.equal(
    credentialStatus({...credential, hasKey: false}).label,
    'Not available on this device',
  );
});
