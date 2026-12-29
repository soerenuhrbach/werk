import assert from 'node:assert/strict';
import {test} from 'node:test';

import {type ComponentType, createElement, type Provider} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

// Loaded through variables so tsconfig.node.json doesn't need JSX/DOM settings for renderer .tsx modules.
const cardModule = '../src/renderer/src/features/transcript/key-error-card.tsx';
const contextModule = '../src/renderer/src/features/transcript/key-fix.ts';

async function render(text: string, usesClaudeCodeConfig: boolean) {
  const {KeyErrorCard} = (await import(cardModule)) as {
    KeyErrorCard: ComponentType<{text: string; offer: boolean}>;
  };

  const {KeyFixContext} = (await import(contextModule)) as {
    KeyFixContext: {Provider: Provider<unknown>};
  };

  return renderToStaticMarkup(
    createElement(
      KeyFixContext.Provider,
      {value: {provider: 'Anthropic', usesClaudeCodeConfig}},
      createElement(KeyErrorCard, {text, offer: true}),
    ),
  );
}

/** What's readable without opening the details. */
const shown = (html: string) => html.replace(/<pre[^]*<\/pre>/, '');

test('a key that comes from Claude Code settings is not asked for in the thread', async () => {
  const refused =
    'The provider refused the request (400): Claude Code has no key n8n Werk can use. Set an API key.';

  const html = await render(refused, true);
  assert.doesNotMatch(html, /<input/);
  assert.match(shown(html), /has no key n8n Werk can use/);

  const rejected = await render(
    'The provider rejected the API key (401). Check it in Settings.',
    true,
  );
  assert.doesNotMatch(rejected, /<input/);
  assert.match(shown(rejected), /from your Claude Code settings/);

  assert.match(await render(refused, false), /<input/);
});
