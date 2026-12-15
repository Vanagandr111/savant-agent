export const deUpdateChannel = {
  title: 'Update-Kanal',
  description:
    'Stabil installiert nur veröffentlichte Releases. Dev-Builds werden aus dem main-Branch gebaut und nur auf Wunsch installiert.',
  stable: 'Stabile Releases',
  main: 'Dev-Builds',
  stableConfirmTitle: 'Zu stabilen Releases wechseln?',
  stableConfirmBody:
    'Savant wechselt zum neuesten veröffentlichten Release, das älter sein kann als der Code, den du gerade nutzt. Von neuerem Code geschriebene Daten werden eventuell nicht korrekt gelesen – sichere sie vorher.',
  stableConfirm: 'Zu Stabil wechseln',
  failed: 'Update-Kanal konnte nicht geändert werden',
  detailsLabel: 'Kanal',
  branch: (b: string) => `Branch: ${b}`,
  change: 'Ändern',
  latestRelease: (v: string) => `Du nutzt das neueste stabile Release (${v}).`,
  rollbackTitle: (v: string) => `Zurück zum stabilen Release ${v}`,
  rollbackBody: (v: string) =>
    `Dieser Build ist neuer als das stabile Release ${v}. Die Installation setzt Savant auf dieses Release zurück.`,
  heldBody: (v: string) =>
    `Dieser Build ist neuer als das stabile Release ${v}, und deine Sitzungen nutzen bereits seine Gateway-Laufzeit, die ${v} nicht öffnen kann. Savant bleibt bei diesem Build, bis ein neueres stabiles Release erscheint.`,
  rollbackAction: (v: string) => `Zurück auf ${v}`,
  allChanges: 'Alle Änderungen ansehen'
}
