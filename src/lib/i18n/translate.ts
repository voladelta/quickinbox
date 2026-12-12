import en from '../../../messages/en.json';
import { DEFAULT_LOCALE, parseLocale, type Locale } from './locales';

type MessageTree = Record<string, unknown>;

// Cache by locale so concurrent server renders can use different languages.
const catalogs: Partial<Record<Locale, MessageTree>> = { en };
const loaders = {
	fr: () => import('../../../messages/fr.json'),
	'zh-CN': () => import('../../../messages/zh-CN.json'),
	es: () => import('../../../messages/es.json')
};

export async function loadCatalog(value: string): Promise<void> {
	const locale = parseLocale(value);
	if (locale === 'en' || catalogs[locale]) return;
	catalogs[locale] = (await loaders[locale]()).default;
}

export type TranslateParams = Record<string, string | number>;

function lookup(tree: MessageTree, key: string): string | undefined {
	let current: unknown = tree;
	for (const part of key.split('.')) {
		if (current === null || typeof current !== 'object' || !(part in current)) {
			return undefined;
		}
		current = (current as MessageTree)[part];
	}
	return typeof current === 'string' ? current : undefined;
}

function interpolate(template: string, params?: TranslateParams): string {
	if (!params) return template;
	return template.replace(/\{(\w+)\}/g, (_, name: string) =>
		params[name] == null ? `{${name}}` : String(params[name])
	);
}

export function translate(locale: string, key: string, params?: TranslateParams): string {
	const resolved = parseLocale(locale);
	const catalog = catalogs[resolved];
	const translated = catalog && lookup(catalog, key);
	const template = translated ?? (resolved !== DEFAULT_LOCALE ? lookup(en, key) : undefined) ?? key;
	return interpolate(template, params);
}

export function plural(
	locale: string,
	oneKey: string,
	otherKey: string,
	count: number,
	params?: TranslateParams
): string {
	const key = count === 1 ? oneKey : otherKey;
	return translate(locale, key, { count, ...params });
}
