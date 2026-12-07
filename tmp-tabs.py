import pathlib

root = pathlib.Path('apps/desktop/src')

# --- A. SkillCatalog: pass installedOnly through ----------------------------
p = root / 'app/capabilities/catalog/skill-catalog.tsx'
s = p.read_text(encoding='utf-8')
old_iface = """interface SkillCatalogProps {
  skills: SkillInfo[]
  agentLayout?: boolean
  profile: ProfileScope"""
new_iface = """interface SkillCatalogProps {
  skills: SkillInfo[]
  agentLayout?: boolean
  /** List only what is installed: no library rows, no library fetch. */
  installedOnly?: boolean
  profile: ProfileScope"""
assert old_iface in s, 'skill-catalog iface'
s = s.replace(old_iface, new_iface, 1)

# find the component's destructuring to thread the prop
old_cb = """    <CatalogBrowser
      actions={actions}
      agentLayout={agentLayout}
      installedEntries={catalog.entries}"""
new_cb = """    <CatalogBrowser
      actions={actions}
      agentLayout={agentLayout}
      installedEntries={catalog.entries}
      installedOnly={installedOnly}"""
assert old_cb in s, 'skill-catalog browser'
s = s.replace(old_cb, new_cb, 1)
p.write_text(s, encoding='utf-8', newline='\n')
print('skill-catalog: installedOnly threaded')

# --- B. SkillsTab: accept and forward installedOnly -------------------------
p = root / 'app/capabilities/skills/skills-tab.tsx'
s = p.read_text(encoding='utf-8')
old_props = """  installedPending?: boolean
  installedError?: unknown
  onRefresh: () => void"""
new_props = """  installedPending?: boolean
  installedError?: unknown
  /** List only installed skills: the catalog's library half stays out. */
  installedOnly?: boolean
  onRefresh: () => void"""
assert old_props in s, 'skills-tab props'
s = s.replace(old_props, new_props, 1)

old_destructure = """  installedPending = false,
  installedError,
  agentControls = true,
  agentLayout = false
}: SkillsTabProps) {"""
new_destructure = """  installedPending = false,
  installedError,
  installedOnly = false,
  agentControls = true,
  agentLayout = false
}: SkillsTabProps) {"""
assert old_destructure in s, 'skills-tab destructure'
s = s.replace(old_destructure, new_destructure, 1)

old_catalog = """      <SkillCatalog
        actions={"""
if old_catalog in s:
    s = s.replace(old_catalog, """      <SkillCatalog
        installedOnly={installedOnly}
        actions={""", 1)
    print('skills-tab: catalog call patched (variant 1)')
else:
    old_catalog2 = """      <SkillCatalog
        agentLayout={agentLayout}"""
    assert old_catalog2 in s, 'skills-tab catalog call'
    s = s.replace(old_catalog2, """      <SkillCatalog
        agentLayout={agentLayout}
        installedOnly={installedOnly}""", 1)
    print('skills-tab: catalog call patched (variant 2)')
p.write_text(s, encoding='utf-8', newline='\n')
print('skills-tab: installedOnly accepted')

# --- C. The page: two new tabs ---------------------------------------------
p = root / 'app/capabilities/index.tsx'
s = p.read_text(encoding='utf-8')

old_modes = "const CAPABILITY_MODES = ['plugins', 'skills', 'connectors', 'toolsets'] as const"
new_modes = "const CAPABILITY_MODES = ['plugins', 'skills', 'installed-plugins', 'installed-skills', 'connectors', 'toolsets'] as const"
assert old_modes in s, 'modes const'
s = s.replace(old_modes, new_modes, 1)

old_half = "const CAPABILITIES_MODES = ['plugins', 'skills'] as const"
new_half = "const CAPABILITIES_MODES = ['plugins', 'skills', 'installed-plugins', 'installed-skills'] as const"
assert old_half in s, 'capabilities modes'
s = s.replace(old_half, new_half, 1)

old_tabs = """  const tabs: Record<CapabilityMode, Omit<PageShellTab, 'id'>> = {
    skills: { label: t.skills.tabSkills, meta: skills?.length ?? null },
    plugins: { label: t.skills.tabPlugins },"""
new_tabs = """  const tabs: Record<CapabilityMode, Omit<PageShellTab, 'id'>> = {
    skills: { label: t.skills.tabSkills, meta: skills?.length ?? null },
    plugins: { label: t.skills.tabPlugins },
    'installed-plugins': { label: t.skills.tabInstalledPlugins },
    'installed-skills': { label: t.skills.tabInstalledSkills, meta: skills?.length ?? null },"""
assert old_tabs in s, 'tabs record'
s = s.replace(old_tabs, new_tabs, 1)

old_wants = """  const wantsSkills = modes.includes('skills')
  const wantsToolsets = modes.includes('toolsets')
  const wantsPlugins = modes.includes('plugins')"""
new_wants = """  const wantsSkills = modes.includes('skills') || modes.includes('installed-skills')
  const wantsToolsets = modes.includes('toolsets')
  const wantsPlugins = modes.includes('plugins') || modes.includes('installed-plugins')"""
assert old_wants in s, 'wants'
s = s.replace(old_wants, new_wants, 1)

old_warm = "usePluginCatalogWarmup(mode, presentation.installedPlugins || !wantsPlugins)"
new_warm = "usePluginCatalogWarmup(\n    mode,\n    presentation.installedPlugins || !wantsPlugins || mode === 'installed-plugins'\n  )"
assert old_warm in s, 'warmup'
s = s.replace(old_warm, new_warm, 1)

old_plugins_tab = """        <PluginsTab
          agentControls={agentControls}
          agentLayout={presentation.agentLayout}
          installedOnly={presentation.installedPlugins}"""
new_plugins_tab = """        <PluginsTab
          agentControls={agentControls}
          agentLayout={presentation.agentLayout}
          installedOnly={presentation.installedPlugins || mode === 'installed-plugins'}"""
assert old_plugins_tab in s, 'plugins tab render'
s = s.replace(old_plugins_tab, new_plugins_tab, 1)

old_skills_tab = """    skills: () => (
      <SkillsTab
        agentControls={agentControls}
        agentLayout={presentation.agentLayout}"""
new_skills_tab = """    skills: () => (
      <SkillsTab
        agentControls={agentControls}
        agentLayout={presentation.agentLayout}
        installedOnly={mode === 'installed-skills'}"""
assert old_skills_tab in s, 'skills tab render'
s = s.replace(old_skills_tab, new_skills_tab, 1)

p.write_text(s, encoding='utf-8', newline='\n')
print('index: two installed tabs wired')

# --- D. i18n labels ---------------------------------------------------------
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
    p = root / f'apps/desktop/src/i18n/{name}.ts'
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
p = root / 'apps/desktop/src/i18n/types.ts'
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
