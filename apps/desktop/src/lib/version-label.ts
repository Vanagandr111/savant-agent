/**
 * The one short form every surface names a version by: `<release>+<distance>`
 * (`0.21.5+1913`), matching `hermes --version` minus its commit. The commit
 * (`.g<sha>`, `.dirty`) is build metadata the expanded version details show in
 * full; in a label it only adds noise. Callers own the `v` prefix, which the
 * localized copy already carries.
 */
export function shortVersion(version: string): string {
  return version.replace(/^v/, '').replace(/(\+\d+)\.g[0-9a-f]+(?:\.dirty)?$/i, '$1')
}

/** ` Dev` for a build cut from the `dev` branch, empty for a release build. The branch, not
 *  the update channel: packages own their channel, and a source checkout answers a different
 *  question. Part of the build's name rather than UI copy, so no locale carries it.
 *  A channel-build stamp carries its channel instead of a branch, so `dev` there counts too —
 *  the name describes where the build was cut, whatever field recorded it. */
export function devBuildSuffix(branch?: string | null, channel?: string | null): string {
  return branch === 'dev' || channel === 'dev' ? ' Dev' : ''
}

/** The version as a label: `1.0.62` for a release, `1.0.62 Dev` for a dev build. */
export function shortVersionLabel(version: string, branch?: string | null, channel?: string | null): string {
  return `${shortVersion(version)}${devBuildSuffix(branch, channel)}`
}

/** Two names for the same release (`0.22.0`, `0.22.0+19.gabc`, `0.22.0 (stable #4, abc)`)
 *  describe one build; a caller naming participants uses this to avoid repeating it. */
export function sameVersionLine(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) {
    return false
  }

  const core = /\d+\.\d+\.\d+/
  return (a.match(core)?.[0] ?? shortVersion(a)) === (b.match(core)?.[0] ?? shortVersion(b))
}
