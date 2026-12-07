import pathlib

root = pathlib.Path('apps/desktop/src')

def insert_after_first(s: str, key: str, addition: str) -> tuple[str, bool]:
    idx = s.find(key)
    if idx == -1:
        return s, False
    line_end = s.find('\n', idx)
    s = s[: line_end] + addition + s[line_end:]
    return s, True


texts = {
    'ru': ('Установленные плагины', 'Установленные навыки'),
    'en': ('Installed plugins', 'Installed skills'),
    'de': ('Installierte Plugins', 'Installierte Skills'),
    'es': ('Plugins instalados', 'Skills instaladas'),
    'fr': ('Plugins installés', 'Compétences installées'),
    'ja': ('インストール済みプラグイン', 'インストール済みスキル'),
    'zh': ('已安装插件', '已安装技能'),
    'zh-hant_command_center': ('已安裝外掛', '已安裝技能'),
    'ar_command_center': ('الإضافات المثبتة', 'المهارات المثبتة'),
}
for name, (plugins_label, skills_label) in texts.items():
    p = root / 'i18n' / f'{name}.ts'
    s = p.read_text(encoding='utf-8')
    if 'tabInstalledPlugins' in s:
        print(name, 'already has installed tabs')
        continue
    key = 'tabSkills:'
    idx = s.find(key)
    assert idx != -1, f'{name}: no tabSkills'
    line_start = s.rfind('\n', 0, idx) + 1
    line = s[line_start : s.find('\n', idx)]
    indent = line[: len(line) - len(line.lstrip())]
    addition = f"\n{indent}tabInstalledPlugins: '{plugins_label}',\n{indent}tabInstalledSkills: '{skills_label}',"
    s, ok = insert_after_first(s, key, addition)
    assert ok, name
    if name == 'ru' and 'tabPlugins:' not in s:
        # ru never carried the plain Plugins label; the default launcher language needs it.
        s, ok = insert_after_first(s, 'tabInstalledSkills:', "\n    tabPlugins: 'Плагины',")
        assert ok, 'ru tabPlugins'
        print('ru: tabPlugins added')
    p.write_text(s, encoding='utf-8', newline='\n')
    print(name, 'labels added')

# types
p = root / 'i18n' / 'types.ts'
s = p.read_text(encoding='utf-8')
if 'tabInstalledPlugins' not in s:
    key = 'tabSkills:'
    idx = s.find(key)
    assert idx != -1, 'types tabSkills'
    line_start = s.rfind('\n', 0, idx) + 1
    line = s[line_start : s.find('\n', idx)]
    indent = line[: len(line) - len(line.lstrip())]
    addition = f"\n{indent}tabInstalledPlugins: string;\n{indent}tabInstalledSkills: string;"
    s, ok = insert_after_first(s, key, addition)
    assert ok, 'types'
    p.write_text(s, encoding='utf-8', newline='\n')
    print('types labels added')
