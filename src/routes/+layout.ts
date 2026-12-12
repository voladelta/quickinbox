import { loadCatalog } from '$lib/i18n/translate';
import type { LayoutLoad } from './$types';

// Make synchronous translations available before rendering and hydration.
export const load: LayoutLoad = async ({ data }) => {
	await loadCatalog(data.locale);
	return data;
};
