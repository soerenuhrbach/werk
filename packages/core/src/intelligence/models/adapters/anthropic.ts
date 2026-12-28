import {createAnthropic} from '@ai-sdk/anthropic';

import {createClaudeCodeFetch} from '../subscriptions/claude-cli.ts';
import type {Adapter} from './adapter.ts';
import {guardedFetch, withRequestGuard} from './request-guard.ts';

export const anthropic: Adapter = {
  create: (id, {apiKey, baseURL, headers, subscription, claudeCode}) =>
    claudeCode || subscription?.kind === 'claude-cli'
      ? createAnthropic({
          apiKey: 'claude-code',
          headers,
          fetch: withRequestGuard(
            createClaudeCodeFetch(
              subscription?.kind === 'claude-cli'
                ? {
                    configDir: subscription.configDir,
                    accountId: subscription.accountId,
                  }
                : {userConfig: true},
            ),
          ),
        })(id)
      : createAnthropic({apiKey, baseURL, headers, fetch: guardedFetch})(id),
};
