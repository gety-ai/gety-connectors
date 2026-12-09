// Keeps every connector's manifest.json and package.json in sync.
//
// package.json `version` (owned by changesets) is the source of truth for the
// version; manifest.json is the source of truth for everything else. This
// script writes the version into manifest.json and regenerates package.json
// `description`, `files` and `gety` (the full manifest) from it. It also checks
// the manifest's `translations`, which Gety reads leniently and so never
// reports mistakes in.
//
//   deno task sync         write the derived fields
//   deno task sync:check   fail if anything is out of sync (CI)

import {
	type Connector,
	exists,
	formatJson,
	license,
	listConnectors,
	type Manifest,
	type ManifestConfigField,
	oneLine,
	packageFiles,
	type PackageJson,
	readJson,
	repositoryUrl,
	setManifestVersion,
	TRANSLATIONS_MIN_GETY_APP_VERSION,
} from './connectors.ts';

export interface SyncResult {
	/** Files whose content differs from the synced content. */
	outOfSync: string[];
	/** Problems the script cannot fix by itself. */
	errors: string[];
}

export async function syncConnectors(write: boolean): Promise<SyncResult> {
	const result: SyncResult = { outOfSync: [], errors: [] };
	// Manifest id -> the connector that declares it. Gety identifies an
	// installed connector by this id, so two connectors must never share one.
	const manifestIds = new Map<string, string>();
	for (const connector of await listConnectors()) {
		await syncConnector(connector, write, result, manifestIds);
	}
	return result;
}

async function syncConnector(
	connector: Connector,
	write: boolean,
	result: SyncResult,
	manifestIds: Map<string, string>,
): Promise<void> {
	const label = `connectors/${connector.short}`;
	const manifestPath = new URL('manifest.json', connector.dir);
	const packagePath = new URL('package.json', connector.dir);
	if (!(await exists(packagePath))) {
		result.errors.push(`${label}: package.json is missing`);
		return;
	}
	const pkg = await readJson<PackageJson>(packagePath);
	const manifestText = await Deno.readTextFile(manifestPath);
	const syncedManifestText = setManifestVersion(manifestText, pkg.version);
	const manifest = JSON.parse(syncedManifestText) as Manifest;

	const idOwner = manifestIds.get(manifest.id);
	if (idOwner === undefined) {
		manifestIds.set(manifest.id, label);
	} else {
		result.errors.push(
			`${label}/manifest.json: id "${manifest.id}" is already used by ${idOwner}`,
		);
	}
	if (pkg.name !== connector.packageName) {
		result.errors.push(
			`${label}/package.json: name must be ${connector.packageName}`,
		);
	}
	if (
		pkg.repository?.url !== repositoryUrl ||
		pkg.repository?.directory !== label
	) {
		result.errors.push(
			`${label}/package.json: repository must be { url: ${repositoryUrl}, directory: ${label} }`,
		);
	}
	if (pkg.publishConfig?.access !== 'public') {
		result.errors.push(
			`${label}/package.json: publishConfig.access must be public`,
		);
	}
	if (pkg.license !== license) {
		result.errors.push(`${label}/package.json: license must be ${license}`);
	}
	if (!(await exists(new URL('CHANGELOG.md', connector.dir)))) {
		result.errors.push(`${label}: CHANGELOG.md is missing`);
	}
	if (
		!manifest.icon || !(await exists(new URL(manifest.icon, connector.dir)))
	) {
		result.errors.push(
			`${label}: manifest.json icon must name an existing file`,
		);
	}

	result.errors.push(
		...translationErrors(manifest).map((error) =>
			`${label}/manifest.json: ${error}`
		),
	);

	pkg.description = oneLine(manifest.description);
	pkg.files = packageFiles(manifest);
	pkg.gety = manifest;
	const syncedPackageText = formatJson(pkg);

	if (syncedManifestText !== manifestText) {
		result.outOfSync.push(`${label}/manifest.json`);
		if (write) {
			await Deno.writeTextFile(manifestPath, syncedManifestText);
		}
	}
	if (syncedPackageText !== (await Deno.readTextFile(packagePath))) {
		result.outOfSync.push(`${label}/package.json`);
		if (write) {
			await Deno.writeTextFile(packagePath, syncedPackageText);
		}
	}
}

/**
 * What is wrong with `manifest.translations`. Gety skips each of these and
 * shows the original text instead, so a mistake would go unnoticed: a part
 * of the wrong shape, an unknown key, an empty text, a field id or option
 * value the manifest does not have, a translation of a text the manifest
 * does not have, or a `min_gety_app_version` too old to read translations.
 */
export function translationErrors(manifest: Manifest): string[] {
	if (!('translations' in manifest)) {
		return [];
	}
	const errors: string[] = [];
	const block: unknown = manifest.translations;
	if (!isObject(block)) {
		return ['translations must be an object of language blocks'];
	}
	if (
		versionBelow(
			manifest.min_gety_app_version,
			TRANSLATIONS_MIN_GETY_APP_VERSION,
		)
	) {
		errors.push(
			`translations require min_gety_app_version ${TRANSLATIONS_MIN_GETY_APP_VERSION} or later (declared: ${manifest.min_gety_app_version})`,
		);
	}
	const fields = new Map(
		(manifest.config?.fields ?? []).map((field) => [field.id, field]),
	);
	for (const [tag, language] of Object.entries(block)) {
		const at = `translations.${tag}`;
		if (!isObject(language)) {
			errors.push(`${at} must be an object`);
			continue;
		}
		for (const [key, value] of Object.entries(language)) {
			switch (key) {
				case 'name':
					checkText(errors, `${at}.name`, value, true);
					break;
				case 'description':
					checkText(
						errors,
						`${at}.description`,
						value,
						manifest.description !== undefined,
					);
					break;
				case 'fields':
					checkFields(errors, `${at}.fields`, value, fields);
					break;
				default:
					errors.push(`${at}.${key} is not a translatable text`);
			}
		}
	}
	return errors;
}

function checkFields(
	errors: string[],
	at: string,
	value: unknown,
	fields: Map<string, ManifestConfigField>,
): void {
	if (!isObject(value)) {
		errors.push(`${at} must be an object of field translations by field id`);
		return;
	}
	for (const [id, translation] of Object.entries(value)) {
		const field = fields.get(id);
		if (field === undefined) {
			errors.push(`${at}.${id}: config.fields has no field "${id}"`);
			continue;
		}
		if (!isObject(translation)) {
			errors.push(`${at}.${id} must be an object`);
			continue;
		}
		for (const [key, text] of Object.entries(translation)) {
			const path = `${at}.${id}.${key}`;
			switch (key) {
				case 'title':
					checkText(errors, path, text, true);
					break;
				case 'description':
				case 'placeholder':
					checkText(errors, path, text, field[key] !== undefined);
					break;
				case 'options':
					checkOptions(errors, path, text, field);
					break;
				default:
					errors.push(`${path} is not a translatable text`);
			}
		}
	}
}

function checkOptions(
	errors: string[],
	at: string,
	value: unknown,
	field: ManifestConfigField,
): void {
	if (field.options === undefined) {
		errors.push(`${at}: field "${field.id}" has no options`);
		return;
	}
	if (!isObject(value)) {
		errors.push(`${at} must be an object of labels by option value`);
		return;
	}
	const values = new Set(field.options.map((option) => option.value));
	for (const [optionValue, label] of Object.entries(value)) {
		checkText(errors, `${at}.${optionValue}`, label, values.has(optionValue));
	}
}

/** `exists`: whether the manifest has the original text this translates. */
function checkText(
	errors: string[],
	at: string,
	value: unknown,
	exists: boolean,
): void {
	if (!exists) {
		errors.push(`${at} translates a text the manifest does not have`);
	} else if (typeof value !== 'string' || value === '') {
		errors.push(`${at} must be a non-empty string`);
	}
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether SemVer `version` sorts below the release `minimum`; a version that
 * is not SemVer does too, as Gety rejects it.
 */
export function versionBelow(version: string, minimum: string): boolean {
	const parse = (text: string) =>
		/^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(text);
	const actual = parse(version);
	const required = parse(minimum);
	if (actual === null || required === null) {
		return true;
	}
	for (let part = 1; part <= 3; part++) {
		const difference = Number(actual[part]) - Number(required[part]);
		if (difference !== 0) {
			return difference < 0;
		}
	}
	// A pre-release sorts below its release.
	return actual[4] !== undefined;
}

if (import.meta.main) {
	const check = Deno.args.includes('--check');
	const { outOfSync, errors } = await syncConnectors(!check);
	if (check && outOfSync.length > 0) {
		errors.push(
			...outOfSync.map((file) =>
				`${file} is out of sync with package.json version / manifest.json; run \`deno task sync\``
			),
		);
	} else {
		for (const file of outOfSync) {
			console.log(`synced ${file}`);
		}
	}
	if (errors.length > 0) {
		for (const error of errors) {
			console.error(`error: ${error}`);
		}
		Deno.exit(1);
	}
	console.log(check ? 'everything is in sync' : 'sync complete');
}
