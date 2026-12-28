import {createAnthropic} from '@ai-sdk/anthropic';

import {createClaudeCodeFetch} from '../subscriptions/claude-cli.ts';
import type {Adapter} from './adapter.ts';
import {guardedFetch, withRequestGuard} from './request-guard.ts';

export const anthropic: Adapter = {
  create: (id, {apiKey, baseURL, headers, subscription, claudeCode}) => {
    if (subscription?.kind === 'claude-cli') {
      return createAnthropic({
        apiKey: 'claude-subscription',
        headers,
        fetch: withRequestGuard(
          createClaudeCodeFetch({
            configDir: subscription.configDir,
            accountId: subscription.accountId,
          }),
        ),
      })(id);
    }

    if (claudeCode) {
      if (!apiKey || !baseURL)
        throw new Error('Claude Code needs an API key and a base URL.');

      return createAnthropic({
        apiKey: 'claude-code',
        headers,
        fetch: withRequestGuard(
          createClaudeCodeFetch({endpoint: {baseURL, apiKey, headers}}),
        ),
      })(id);
    }

    return createAnthropic({apiKey, baseURL, headers, fetch: guardedFetch})(id);
  },
};
