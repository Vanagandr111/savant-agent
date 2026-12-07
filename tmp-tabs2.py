import pathlib

root = pathlib.Path('apps/desktop/src')

# --- A. ScopedSkillCatalog destructures the prop ----------------------------
p = root / 'app/capabilities/catalog/skill-catalog.tsx'
s = p.read_text(encoding='utf-8')
old = """function ScopedSkillCatalog({
  skills,
  agentLayout,
  profile,
  query,
  onQueryChange,
  actions,
  installedPending,
  notice,
  renderInstalledDetail,
  renderInstalledAction
}: SkillCatalogProps) {"""
new = """function ScopedSkillCatalog({
  skills,
  agentLayout,
  installedOnly = false,
  profile,
  query,
  onQueryChange,
  actions,
  installedPending,
  notice,
  renderInstalledDetail,
  renderInstalledAction
}: SkillCatalogProps) {"""
assert old in s, 'ScopedSkillCatalog destructure'
s = s.replace(old, new, 1)
p.write_text(s, encoding='utf-8', newline='\n')
print('skill-catalog destructures installedOnly')

# --- B. tabContent: the two installed tabs ----------------------------------
p = root / 'app/capabilities/index.tsx'
s = p.read_text(encoding='utf-8')
anchor = """    toolsets: () =>
      presentation.agentLayout ? ("""
assert anchor in s, 'tabContent toolsets anchor'
added = """    'installed-plugins': () =>
      redesign && !pluginsReachable ? (
        <PluginsElsewhere onOpenAgentSettings={openAgentSettings} />
      ) : (
        <PluginsTab
          agentControls={agentControls}
          agentLayout={presentation.agentLayout}
          installedOnly
          key={`installed-plugins-${scope.key}`}
          onQueryChange={setQuery}
          profile={scope.profile}
          query={query}
          scopeLabel={scope.label}
          scopeSelector={pluginsScopeSelector(agentControls, scope)}
        />
      ),
    'installed-skills': () => (
      <SkillsTab
        agentControls={agentControls}
        agentLayout={presentation.agentLayout}
        installedOnly
        key={`installed-skills-${scope.key}`}
        onQueryChange={setQuery}
        onRefresh={() => void refreshCapabilities()}
        profile={scope.profile}
        query={query}
        skills={skills ?? []}
      />
    ),
"""
s = s.replace(anchor, added + anchor, 1)
p.write_text(s, encoding='utf-8', newline='\n')
print('tabContent: installed tabs added')

# --- C. i18n labels ---------------------------------------------------------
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
    key = 'tabPlugins:'
    idx = s.find(key)
    assert idx != -1, name
    line_start = s.rfind('\n', 0, idx) + 1
    line_end = s.find('\n', idx)
    line = s[line_start:line_end]
    indent = line[: len(line) - len(line.lstrip())]
    addition = f"\n{indent}tabInstalledPlugins: '{plugins_label}',\n{indent}tabInstalledSkills: '{skills_label}',"
    s = s[:line_end] + addition + s[line_end:]
    p.write_text(s, encoding='utf-8', newline='\n')
    print(name, 'labels added')

# types
p = root / 'i18n' / 'types.ts'
s = p.read_text(encoding='utf-8')
if 'tabInstalledPlugins' not in s:
    key = 'tabPlugins:'
    idx = s.find(key)
    assert idx != -1, 'types tabPlugins'
    line_start = s.rfind('\n', 0, idx) + 1
    line_end = s.find('\n', idx)
    line = s[line_start:line_end]
    indent = line[: len(line) - len(line.lstrip())]
    addition = f"\n{indent}tabInstalledPlugins: string;\n{indent}tabInstalledSkills: string;"
    s = s[:line_end] + addition + s[line_end:]
    p.write_text(s, encoding='utf-8', newline='\n')
    print('types labels added')
