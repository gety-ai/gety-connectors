// Which messages are in the sync scope, decided from a message's current
// labels, and the `messages.list` query that approximates the same scope.

/** Labels that keep a message out of the index whatever the settings. */
const EXCLUDED = ['SPAM', 'TRASH', 'DRAFT', 'CHAT'];
/** Gmail categories skipped when `skip_promotions_social` is on. */
export const SKIPPABLE_CATEGORIES = ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL'];

export interface Scope {
	skipPromotionsSocial: boolean;
}

/** True when a message with these current labels belongs in the index. */
export function inScope(labelIds: readonly string[], scope: Scope): boolean {
	return !labelIds.some((label) =>
		EXCLUDED.includes(label) ||
		(scope.skipPromotionsSocial && SKIPPABLE_CATEGORIES.includes(label))
	);
}

/**
 * True when a label change can move a message in or out of the index or
 * change its document (user labels are listed in the content). Read state,
 * stars, archiving, IMPORTANT and other categories cannot.
 */
export function labelChangeMatters(
	labelIds: readonly string[],
	scope: Scope,
	userLabels: ReadonlySet<string>,
): boolean {
	return labelIds.some((label) =>
		label === 'TRASH' || label === 'SPAM' || userLabels.has(label) ||
		(scope.skipPromotionsSocial && SKIPPABLE_CATEGORIES.includes(label))
	);
}

/**
 * The `messages.list` query for the scope, optionally bounded to
 * [after, before) in epoch seconds. Spam and trash are already left out
 * because `includeSpamTrash` is not set. Results are still checked with
 * `inScope`, which is authoritative.
 */
export function listQuery(
	scope: Scope,
	range: { after: number | null; before: number | null } = {
		after: null,
		before: null,
	},
): string {
	const terms = ['-in:drafts', '-in:chats'];
	if (scope.skipPromotionsSocial) {
		terms.push('-category:promotions', '-category:social');
	}
	if (range.after !== null) {
		terms.push(`after:${range.after}`);
	}
	if (range.before !== null) {
		terms.push(`before:${range.before}`);
	}
	return terms.join(' ');
}
