import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AstroIntegration } from 'astro';

type Locale = 'cs' | 'en';

// The CMS stores every upload under a random UUID, so a replaced file gets a new address.
const UPLOAD = /^\/uploads\/[^/]+\.([a-z0-9]{1,8})$/i;

type Section = 'letaky' | 'dokument';

/**
 * The stable address of a leaflet's or document's main file, derived from its slug:
 * `/letaky/<slug>/<slug>.pdf`, the shape the leaflets had before the CMS, and likewise
 * `/dokument/<slug>/<slug>.pdf`. Only files uploaded through the CMS get one; the
 * imported ones keep their own path.
 */
function mainFilePath(section: Section, locale: Locale, slug: string, file: string | undefined): string | undefined {
  const ext = file?.match(UPLOAD)?.[1]?.toLowerCase();
  if (!ext) return undefined;
  return `${locale === 'en' ? '/en' : ''}/${section}/${slug}/${slug}.${ext}`;
}

export function leafletFilePath(locale: Locale, slug: string, file: string | undefined): string | undefined {
  return mainFilePath('letaky', locale, slug, file);
}

export function documentFilePath(locale: Locale, slug: string, file: string | undefined): string | undefined {
  return mainFilePath('dokument', locale, slug, file);
}

/** Where pages link the file. The address exists only in the build, so `astro dev` and the CMS preview link the upload itself. */
export function leafletFileHref(locale: Locale, slug: string, file: string | undefined): string | undefined {
  return (import.meta.env.PROD && leafletFilePath(locale, slug, file)) || file;
}

export function documentFileHref(locale: Locale, slug: string, file: string | undefined): string | undefined {
  return (import.meta.env.PROD && documentFilePath(locale, slug, file)) || file;
}

const COLLECTIONS: [Section, Locale, string][] = [
  ['letaky', 'cs', 'src/content/letaky'],
  ['letaky', 'en', 'src/content/letaky-en'],
  ['dokument', 'cs', 'src/content/dokument'],
  ['dokument', 'en', 'src/content/dokument-en'],
];

/** Each leaflet and document with an uploaded main file: its stable address and the upload it serves. */
export async function mainFiles(): Promise<{ from: string; file: string }[]> {
  const files: { from: string; file: string }[] = [];
  for (const [section, locale, dir] of COLLECTIONS) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.filter(n => n.endsWith('.md')).sort()) {
      const text = await readFile(join(dir, name), 'utf-8');
      const frontmatter = text.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
      const file = frontmatter.match(/^file:\s*['"]?([^'"\n]+?)['"]?\s*$/m)?.[1];
      const from = mainFilePath(section, locale, name.slice(0, -'.md'.length), file);
      if (from && file) files.push({ from, file });
    }
  }
  return files;
}

const NAMED_FILES = 'src/content/soubory';

/** The address part an entry's file name gives: lowercase, without diacritics or other characters. */
function addressSlug(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * The stable address of a file in the "Soubory se stálou adresou" collection:
 * `/soubory/<slug>.<ext>`, with the extension of the upload it serves now. Editors
 * choose the name and can replace the file without changing the address.
 */
export function namedFilePath(slug: string, file: string | undefined): string | undefined {
  const ext = file?.match(UPLOAD)?.[1]?.toLowerCase();
  const name = addressSlug(slug);
  return ext && name ? `/soubory/${name}.${ext}` : undefined;
}

/** Each entry of the collection with an uploaded file: its stable address and the upload it serves. */
export async function namedFiles(warn: (message: string) => void = console.warn): Promise<{ from: string; file: string }[]> {
  const files: { from: string; file: string }[] = [];
  const names = await readdir(NAMED_FILES).catch(() => [] as string[]);
  for (const name of names.filter(n => /\.ya?ml$/.test(n)).sort()) {
    const text = await readFile(join(NAMED_FILES, name), 'utf-8');
    const file = text.match(/^file:\s*['"]?([^'"\n]+?)['"]?\s*$/m)?.[1];
    if (!file) continue;
    const from = namedFilePath(name.replace(/\.ya?ml$/, ''), file);
    if (from) files.push({ from, file });
    else warn(`Named file ${name}: ${file} is not an upload under /uploads/, no stable address published`);
  }
  return files;
}

/**
 * Copy each leaflet's current upload to its stable address in the build and return
 * the `_redirects` rules that serve it there. A redirect would leave the upload's
 * random name in the address bar, and editors copy links from there.
 * The `200` rule to itself outranks older rules for the same path, such as one
 * pointing at the file the leaflet had before the CMS.
 */
async function publishLeafletFiles(dist: URL, warn: (message: string) => void): Promise<string[]> {
  const rules: string[] = [];
  for (const { from, file } of [...await mainFiles(), ...await namedFiles(warn)]) {
    const source = new URL(`.${file}`, dist);
    const target = new URL(`.${from}`, dist);
    try {
      await mkdir(new URL('.', target), { recursive: true });
      await copyFile(source, target);
      rules.push(`${from} ${from} 200`);
    } catch (error) {
      // Without the upload in the build, at least lead to wherever it is served.
      warn(`Leaflet file ${file} for ${from} not copied: ${String(error)}`);
      rules.push(`${from} ${file} 302`);
    }
  }
  return rules;
}

/**
 * Publishes the leaflets' stable addresses in the build. nua has already merged
 * `public/_redirects` and the config's `redirects` into `dist/_redirects`; the rules
 * for the leaflets go ahead of those and replace any for the same path, since
 * `public/_redirects` still points some of them at the file the leaflet had before
 * the CMS. The CMS merges the editors' `src/_redirects` in after this, ahead of
 * everything, so an editor's rule for the path still wins.
 */
export function leafletFileAddresses(): AstroIntegration {
  return {
    name: 'ochrance:leaflet-files',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const rules = await publishLeafletFiles(dir, message => logger.warn(message));
        if (!rules.length) return;
        const target = new URL('_redirects', dir);
        const sources = new Set(rules.map(rule => rule.split(' ')[0]));
        const built = (await readFile(target, 'utf-8').catch(() => ''))
          .split('\n')
          .filter(line => line.trim() && !sources.has(line.trim().split(/\s+/)[0]));
        await writeFile(target, [...rules, ...built, ''].join('\n'), 'utf-8');
        logger.info(`Published ${rules.length} leaflet, document and named files at their stable addresses`);
      },
    },
  };
}
