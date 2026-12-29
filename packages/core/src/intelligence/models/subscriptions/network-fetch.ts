import {readFileSync} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import {Readable} from 'node:stream';
import tls from 'node:tls';

/** The first of these variables that is set, in either casing. */
function setting(env: NodeJS.ProcessEnv, ...names: string[]) {
  for (const name of names) {
    const value = (env[name] || env[name.toLowerCase()])?.trim();
    if (value) return value;
  }

  return undefined;
}

/** The proxy Claude Code uses in this environment: one for every URL, whatever the variable is called. */
export function claudeProxy(env: NodeJS.ProcessEnv): string | undefined {
  return setting(env, 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY');
}

export function claudeNoProxy(env: NodeJS.ProcessEnv): string | undefined {
  return setting(env, 'NO_PROXY');
}

function certificate(env: NodeJS.ProcessEnv, name: string) {
  const path = setting(env, name);
  if (!path) return undefined;

  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new Error(
      `The file ${name} names in your Claude Code setup can't be read.`,
    );
  }
}

/**
 * A `fetch` that goes through the proxy and uses the certificates set for Claude Code in `env`. Node's own takes neither
 * for a single request, so it's only replaced where one of them is set.
 */
export function fetchLikeClaude(env: NodeJS.ProcessEnv): typeof fetch {
  const proxy = claudeProxy(env);
  const extraCa = certificate(env, 'NODE_EXTRA_CA_CERTS');
  const cert = certificate(env, 'CLAUDE_CODE_CLIENT_CERT');
  const key = certificate(env, 'CLAUDE_CODE_CLIENT_KEY');
  if (!proxy && !extraCa && !cert) return fetch;

  const proxyEnv = {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    NO_PROXY: claudeNoProxy(env),
  };

  const secure = {
    ...(extraCa ? {ca: [...tls.getCACertificates('default'), extraCa]} : {}),
    ...(cert
      ? {cert, key, passphrase: env.CLAUDE_CODE_CLIENT_KEY_PASSPHRASE}
      : {}),
  };

  return async (input, init) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach(
      (value, name) => (headers[name] = value),
    );

    const agent =
      url.protocol === 'https:'
        ? new https.Agent({proxyEnv, ...secure})
        : new http.Agent({proxyEnv});

    return new Promise<Response>((resolve, reject) => {
      const req = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          agent,
          method: init?.method,
          headers,
          signal: init?.signal ?? undefined,
        },
        res => {
          const status = res.statusCode ?? 502;

          // Like `redirect: 'error'`: a key never follows one.
          if (status >= 300 && status < 400) {
            res.destroy();
            reject(new Error('The endpoint answered with a redirect.'));

            return;
          }

          const answered = new Headers();
          for (const [name, values] of Object.entries(res.headersDistinct))
            for (const value of values ?? []) answered.append(name, value);

          resolve(
            new Response(
              status === 204 ? null : (Readable.toWeb(res) as ReadableStream),
              {status, headers: answered},
            ),
          );
        },
      );

      req.on('error', error =>
        reject(new Error('fetch failed', {cause: error})),
      );
      req.end(init?.body);
    });
  };
}
