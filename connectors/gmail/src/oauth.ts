// The OAuth access Gety hands a connector whose manifest declares `oauth`.
//
// Mirrors `OAuthAccess` from the OAuth framework spec (gety
// docs/specs/261228-deno-connector-oauth, design §SDK): the SDK sets
// `this.oauth` before `onLoad`, and its `fetch` adds the bearer token and
// throws `OAuthUnauthorizedError` on HTTP 401. The vendored SDK does not have
// it yet; once vendor/gety-deno is synced to a Gety commit with the framework's
// SDK change, this file is replaced by the SDK's own type.

export interface OAuthAccess {
	readonly accessToken: string;
	readonly expiresAt: Date;
	/** Adds `Authorization: Bearer`; throws `OAuthUnauthorizedError` on 401. */
	fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** The connector's `oauth` field as the SDK runner sets it. */
export function oauthOf(connector: object): OAuthAccess | null {
	const value = (connector as { oauth?: unknown }).oauth;
	if (value == null) {
		return null;
	}
	const access = value as Partial<OAuthAccess>;
	if (
		typeof access.fetch !== 'function' ||
		!(access.expiresAt instanceof Date)
	) {
		throw new TypeError('oauth access from the host has an unexpected shape');
	}
	return value as OAuthAccess;
}
