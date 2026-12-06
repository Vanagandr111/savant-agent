import pathlib

p = pathlib.Path('apps/desktop/electron/updater-process.ts')
s = p.read_text(encoding='utf-8')

old = """  for (const candidate of realRoot ? historicalLauncherCandidates(updateRoot, isWindows, hermesHome) : []) {
    const probe: LauncherDirectoryProbe = probeLauncherInstallDirectory(candidate, updateRoot, hermesHome)

    if (probe.root === realRoot) {
      return { launcher: candidate, timedOut: null }
    }"""
new = """  for (const candidate of realRoot ? historicalLauncherCandidates(updateRoot, isWindows, hermesHome) : []) {
    const probe: LauncherDirectoryProbe = probeLauncherInstallDirectory(candidate, updateRoot, hermesHome)

    if (probe.root === realRoot) {
      return { launcher: candidate, timedOut: null, trusted: true }
    }"""
assert old in s
s = s.replace(old, new, 1)
p.write_text(s, encoding='utf-8', newline='\n')
print('matched probe marks trusted')
