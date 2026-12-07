import pathlib

root = pathlib.Path('apps/desktop/src')

# 1) catalog-data.ts: type + parsed field
p = root / 'app/capabilities/catalog/catalog-data.ts'
s = p.read_text(encoding='utf-8')
a = '  description: string\n  overview: string'
assert s.count(a) == 1, 'type anchor'
s = s.replace(a, '  description: string\n  /** Russian copy of the description; the desktop shows it under the ru locale. */\n  description_ru?: string\n  overview: string', 1)
a = '  const description = text(row.description)\n'
assert s.count(a) == 1, 'parse anchor'
s = s.replace(a, a + '  const descriptionRu = text(row.description_ru)\n', 1)
a = '    name,\n    description,\n    overview: text(row.overview),'
assert s.count(a) == 1, 'object anchor'
s = s.replace(a, '    name,\n    description,\n    description_ru: descriptionRu || undefined,\n    overview: text(row.overview),', 1)
p.write_text(s, encoding='utf-8', newline='\n')
print('catalog-data: description_ru')

# 2) helper
helper_path = root / 'app/capabilities/catalog/catalog-description.ts'
helper_path.write_text(
    "import type { CatalogEntry } from './catalog-data'\n"
    "import { $requestedLocale } from '@/i18n/runtime'\n"
    "\n"
    "/** The catalog's optional Russian copy wins under the ru locale; everything else stays as shipped. */\n"
    "export const localizedDescription = (entry: CatalogEntry): string => {\n"
    "  const requested = $requestedLocale.get()\n"
    "  const lang = requested ?? (typeof navigator === 'undefined' ? 'en' : navigator.language)\n"
    "  return lang.startsWith('ru') && entry.description_ru ? entry.description_ru : entry.description\n"
    "}\n",
    encoding='utf-8',
)
print('helper written')

# 3) renders
def patch_file(path: str, pairs: list[tuple[str, str]], count_check: bool = True):
    fp = root / path
    txt = fp.read_text(encoding='utf-8')
    for old, new in pairs:
        n = txt.count(old)
        if count_check:
            assert n >= 1, f'{path}: missing {old[:60]!r}'
        txt = txt.replace(old, new)
    fp.write_text(txt, encoding='utf-8', newline='\n')
    print('patched', path)


patch_file(
    'app/capabilities/catalog/catalog-card.tsx',
    [
        ("import { CatalogMetadata }", "import { localizedDescription } from './catalog-description'\nimport { CatalogMetadata }")
        if 'import { CatalogMetadata }' in (root / 'app/capabilities/catalog/catalog-card.tsx').read_text(encoding='utf-8')
        else ('import {', "import { localizedDescription } from './catalog-description'\nimport {"),
        ('{entry.description}', '{localizedDescription(entry)}'),
    ],
)

patch_file(
    'app/capabilities/catalog/catalog-detail.tsx',
    [
        ('import { CatalogMetadata }', "import { localizedDescription } from './catalog-description'\nimport { CatalogMetadata }"),
        ('{entry.description}', '{localizedDescription(entry)}'),
        ('entry.overview !== entry.description', 'entry.overview !== localizedDescription(entry)'),
    ],
)

patch_file(
    'app/capabilities/catalog/catalog-list-row.tsx',
    [
        ('import { CatalogMetadata }', "import { localizedDescription } from './catalog-description'\nimport { CatalogMetadata }")
        if 'import { CatalogMetadata }' in (root / 'app/capabilities/catalog/catalog-list-row.tsx').read_text(encoding='utf-8')
        else ('import { useI18n }', "import { localizedDescription } from './catalog-description'\nimport { useI18n }"),
        ('{entry.description}', '{localizedDescription(entry)}'),
    ],
)

patch_file(
    'app/capabilities/catalog/catalog-browser.tsx',
    [
        ('import { useI18n }', "import { localizedDescription } from './catalog-description'\nimport { useI18n }"),
        ('description={entry.description}', 'description={localizedDescription(entry)}'),
    ],
)
