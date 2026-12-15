export const esUpdateChannel = {
  title: 'Canal de actualizaciones',
  description: 'Estable instala solo versiones publicadas. Las compilaciones dev se crean desde la rama main y solo se instalan a petición.',
  stable: 'Versiones estables',
  main: 'Compilaciones dev',
  stableConfirmTitle: '¿Cambiar a versiones estables?',
  stableConfirmBody:
    'Savant pasará a la última versión publicada, que puede ser más antigua que el código que usas ahora. Los datos escritos por código más nuevo podrían no leerse bien, así que haz una copia antes.',
  stableConfirm: 'Cambiar a estable',
  failed: 'No se pudo cambiar el canal de actualizaciones',
  detailsLabel: 'Canal',
  branch: (b: string) => `Rama: ${b}`,
  change: 'Cambiar',
  latestRelease: (v: string) => `Tienes la última versión estable (${v}).`,
  rollbackTitle: (v: string) => `Volver a la versión estable ${v}`,
  rollbackBody: (v: string) =>
    `Esta compilación es más reciente que la versión estable ${v}. Al instalarla, Savant vuelve a esa versión.`,
  heldBody: (v: string) =>
    `Esta versión es más reciente que la versión estable ${v}, y tus sesiones ya usan su entorno de gateway, que ${v} no puede abrir. Savant se queda en esta versión hasta que salga una versión estable más reciente.`,
  rollbackAction: (v: string) => `Volver a ${v}`,
  allChanges: 'Ver todos los cambios'
}
