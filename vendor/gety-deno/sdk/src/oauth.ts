/**
 * The OAuth access token of a connector whose manifest declares `oauth`.
 *
 * The token lasts until {@link expiresAt}. A poll that may run longer
 * should end its segment before then, yielding its state, so the next poll
 * starts with a fresh token.
 */
export interface OAuthAccess {
  readonly accessToken: string;
  readonly expiresAt: Date;
  /**
   * `fetch` with `Authorization: Bearer <accessToken>` added. A 401
   * response throws {@link OAuthUnauthorizedError}.
   */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
}

/**
 * The service rejected the access token. Let it end the poll: Gety
 * refreshes the token for the next poll, and asks the user to authorize
 * again if a refreshed token is rejected too.
 */
export class OAuthUnauthorizedError extends Error {
  constructor(message = "the service rejected the OAuth access token") {
    super(message);
    this.name = "OAuthUnauthorizedError";
  }
}

/** @internal The runner builds the connector's access from its StartFrame. */
export function createOAuthAccess(
  accessToken: string,
  expiresAt: Date,
): OAuthAccess {
  return Object.freeze({
    accessToken,
    expiresAt,
    async fetch(input: string | URL, init?: RequestInit): Promise<Response> {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${accessToken}`);
      const response = await fetch(input, { ...init, headers });
      if (response.status === 401) {
        await response.body?.cancel();
        throw new OAuthUnauthorizedError();
      }
      return response;
    },
  });
}

/** Whether `error`, or an error on its `cause` chain, is a rejected token. */
export function isOAuthUnauthorized(error: unknown, maxDepth: number): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < maxDepth && current instanceof Error;
    depth++
  ) {
    if (current instanceof OAuthUnauthorizedError) {
      return true;
    }
    current = current.cause;
  }
  return false;
}
