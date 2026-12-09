import assert from 'node:assert/strict';
import {
	type Manifest,
	TRANSLATIONS_MIN_GETY_APP_VERSION,
} from './connectors.ts';
import { translationErrors, versionBelow } from './sync.ts';

function manifest(translations: unknown, extra: Partial<Manifest> = {}) {
	return {
		id: 'chrome',
		name: 'Google Chrome',
		version: '1.0.0',
		min_gety_app_version: TRANSLATIONS_MIN_GETY_APP_VERSION,
		entry: 'dist/main.js',
		description: 'Indexes Chrome.',
		config: {
			fields: [
				{
					id: 'profile',
					type: 'text',
					title: 'Profile',
					placeholder: 'Default',
				},
				{
					id: 'range',
					type: 'dropdown',
					title: 'Range',
					options: [{ value: '7d', label: 'Last 7 days' }],
				},
			],
		},
		translations,
		...extra,
	} as Manifest;
}

Deno.test('a manifest without translations has nothing to check', () => {
	const { translations: _, ...plain } = manifest(undefined);
	assert.deepEqual(translationErrors(plain as Manifest), []);
});

Deno.test('a complete, well-formed block passes', () => {
	assert.deepEqual(
		translationErrors(manifest({
			'zh-CN': {
				name: '谷歌浏览器',
				description: '索引 Chrome。',
				fields: {
					profile: { title: '配置文件', placeholder: '默认' },
					range: { title: '范围', options: { '7d': '最近 7 天' } },
				},
			},
			en: {},
		})),
		[],
	);
});

Deno.test('every kind of mistake is reported', () => {
	const errors = translationErrors(manifest({
		'zh-CN': {
			name: '',
			title: '不认识的键',
			fields: {
				missing: { title: '不存在' },
				profile: {
					title: 1,
					description: '原文没有说明',
					label: '不认识的键',
				},
				range: {
					placeholder: '原文没有占位',
					options: { '1y': '一年', '7d': '' },
				},
			},
		},
		ja: 'not an object',
		fr: { fields: [] },
		de: { fields: { range: { options: ['7d'] }, profile: { options: {} } } },
	}));
	assert.deepEqual(errors, [
		'translations.zh-CN.name must be a non-empty string',
		'translations.zh-CN.title is not a translatable text',
		'translations.zh-CN.fields.missing: config.fields has no field "missing"',
		'translations.zh-CN.fields.profile.title must be a non-empty string',
		'translations.zh-CN.fields.profile.description translates a text the manifest does not have',
		'translations.zh-CN.fields.profile.label is not a translatable text',
		'translations.zh-CN.fields.range.placeholder translates a text the manifest does not have',
		'translations.zh-CN.fields.range.options.1y translates a text the manifest does not have',
		'translations.zh-CN.fields.range.options.7d must be a non-empty string',
		'translations.ja must be an object',
		'translations.fr.fields must be an object of field translations by field id',
		'translations.de.fields.range.options must be an object of labels by option value',
		'translations.de.fields.profile.options: field "profile" has no options',
	]);
});

Deno.test('a description translation needs an original description', () => {
	assert.deepEqual(
		translationErrors(
			manifest({ en: { description: 'x' } }, { description: undefined }),
		),
		['translations.en.description translates a text the manifest does not have'],
	);
});

Deno.test('translations must be an object', () => {
	for (const translations of [null, 'zh-CN', ['zh-CN']]) {
		assert.deepEqual(translationErrors(manifest(translations)), [
			'translations must be an object of language blocks',
		]);
	}
});

Deno.test('translations need the minimum Gety version', () => {
	for (const version of ['0.8.0', '0.8.1-beta.1', '0.7.9', 'latest']) {
		assert.deepEqual(
			translationErrors(
				manifest({ en: {} }, { min_gety_app_version: version }),
			),
			[
				`translations require min_gety_app_version ${TRANSLATIONS_MIN_GETY_APP_VERSION} or later (declared: ${version})`,
			],
			version,
		);
	}
	for (const version of ['0.8.1', '0.8.2', '0.10.0', '1.0.0-rc.1']) {
		assert.deepEqual(
			translationErrors(
				manifest({ en: {} }, { min_gety_app_version: version }),
			),
			[],
			version,
		);
	}
});

Deno.test('versionBelow follows SemVer precedence', () => {
	assert.equal(versionBelow('0.8.0', '0.8.1'), true);
	assert.equal(versionBelow('0.8.1', '0.8.1'), false);
	assert.equal(versionBelow('0.8.1+build.1', '0.8.1'), false);
	assert.equal(versionBelow('0.8.1-rc.1', '0.8.1'), true);
	assert.equal(versionBelow('0.10.0', '0.8.1'), false);
	assert.equal(versionBelow('1.0', '0.8.1'), true);
});
