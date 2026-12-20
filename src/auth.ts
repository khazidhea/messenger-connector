import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import { InvalidClientMetadataError, InvalidGrantError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { Response } from 'express';
import { now, type Store } from './store.ts';

// Only Claude can be connected: a token never goes to an address outside this list.
const REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

const REQUEST_TTL = 10 * 60;
const CODE_TTL = 60;
const ACCESS_TTL = 60 * 60;
const REFRESH_TTL = 90 * 86_400;
// A refresh answer can get lost on the way, so the old token works a little longer.
const REFRESH_GRACE = 5 * 60;
const CLIENT_TTL = 365 * 86_400;

interface Pending {
  clientId: string;
  redirectUri: string;
  challenge: string;
  state?: string;
}

interface Grant {
  clientId: string;
  kind: 'access' | 'refresh';
  expires: number;
}

export class ClaudeAuth implements OAuthServerProvider {
  readonly #store: Store;
  readonly #mcpUrl: URL;
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(store: Store, mcpUrl: URL) {
    this.#store = store;
    this.#mcpUrl = mcpUrl;
    this.clientsStore = {
      getClient: (id) => store.get<OAuthClientInformationFull>('client', id),
      registerClient: (client) => {
        if (!client.redirect_uris.length || !client.redirect_uris.every((uri) => REDIRECTS.includes(uri)))
          throw new InvalidClientMetadataError('This server accepts only Claude.');
        const registered = client as OAuthClientInformationFull;
        store.set('client', registered.client_id, registered, CLIENT_TTL);
        return registered;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.#checkResource(params.resource);
    const id = token();
    const pending: Pending = { clientId: client.client_id, redirectUri: params.redirectUri, challenge: params.codeChallenge, state: params.state };
    this.#store.set('request', id, pending, REQUEST_TTL);
    res.redirect(`/connect?request=${id}`);
  }

  hasRequest(id: string): boolean {
    return this.#store.get('request', id) !== undefined;
  }

  /** The owner's answer; returns where to send the browser. */
  decide(id: string, approved: boolean): string | undefined {
    const pending = this.#store.get<Pending>('request', id);
    if (!pending) return undefined;
    this.#store.delete('request', id);
    const url = new URL(pending.redirectUri);
    if (approved) {
      const code = token();
      this.#store.set('code', code, pending, CODE_TTL);
      url.searchParams.set('code', code);
    } else url.searchParams.set('error', 'access_denied');
    if (pending.state !== undefined) url.searchParams.set('state', pending.state);
    return url.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.#code(client, code).challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const pending = this.#code(client, code);
    this.#store.delete('code', code);
    if (redirectUri !== undefined && redirectUri !== pending.redirectUri) throw new InvalidGrantError('redirect_uri does not match');
    this.#checkResource(resource);
    return this.#issue(client.client_id);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const grant = this.#store.get<Grant>('token', refreshToken);
    if (grant?.kind !== 'refresh' || grant.clientId !== client.client_id) throw new InvalidGrantError('Unknown refresh token');
    this.#checkResource(resource);
    const left = Math.min(grant.expires - now(), REFRESH_GRACE);
    this.#store.set('token', refreshToken, { ...grant, expires: now() + left }, left);
    return this.#issue(client.client_id);
  }

  async verifyAccessToken(value: string): Promise<AuthInfo> {
    const grant = this.#store.get<Grant>('token', value);
    if (grant?.kind !== 'access') throw new InvalidTokenError('Unknown or expired token');
    return { token: value, clientId: grant.clientId, scopes: [], expiresAt: grant.expires, resource: this.#mcpUrl };
  }

  /** Claude has to be connected again after this. */
  revokeAll(): void {
    for (const ns of ['token', 'code', 'request', 'client']) this.#store.clear(ns);
  }

  get connected(): boolean {
    return this.#store.list<Grant>('token').some((grant) => grant.kind === 'refresh');
  }

  #code(client: OAuthClientInformationFull, code: string): Pending {
    const pending = this.#store.get<Pending>('code', code);
    if (pending?.clientId !== client.client_id) throw new InvalidGrantError('Unknown or expired code');
    return pending;
  }

  #issue(clientId: string): OAuthTokens {
    const access = token();
    const refresh = token();
    this.#store.set('token', access, { clientId, kind: 'access', expires: now() + ACCESS_TTL } satisfies Grant, ACCESS_TTL);
    this.#store.set('token', refresh, { clientId, kind: 'refresh', expires: now() + REFRESH_TTL } satisfies Grant, REFRESH_TTL);
    return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: ACCESS_TTL };
  }

  #checkResource(resource: URL | undefined): void {
    if (resource && resource.href !== this.#mcpUrl.href) throw new InvalidTargetError('Wrong resource');
  }
}

export function token(): string {
  return randomBytes(32).toString('base64url');
}

export function samePassword(given: unknown, expected: string): boolean {
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return typeof given === 'string' && timingSafeEqual(hash(given), hash(expected));
}
