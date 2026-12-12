import type { LayoutServerLoad } from './$types';
import { emptyMailboxCounts } from '$lib/mail/categories';
import { hasAiProvider } from '$lib/server/draft-reply';
import { listLabels } from '$lib/server/labels';
import { getMailboxCounts } from '$lib/server/mail-store';
import { DEFAULT_UI_THEME } from '$lib/ui-theme/ids';
import { DEFAULT_LOCALE } from '$lib/i18n/locales';

export const load: LayoutServerLoad = async ({ locals, platform }) => {
	const db = platform?.env.DB;
	const user = locals.user;
	const [counts, labels, aiDrafting] =
		db && user && !user.must_change_password
			? await Promise.all([
					getMailboxCounts(db, user.id, locals.activeDomainId),
					listLabels(db, user.id),
					hasAiProvider(db, user.id)
				])
			: [emptyMailboxCounts(), [], false];

	return {
		user,
		domains: locals.domains,
		addresses: locals.addresses,
		activeDomainId: locals.activeDomainId,
		accounts: locals.accounts,
		counts,
		labels,
		aiDrafting,
		uiTheme: locals.uiTheme ?? DEFAULT_UI_THEME,
		locale: locals.locale ?? DEFAULT_LOCALE
	};
};
