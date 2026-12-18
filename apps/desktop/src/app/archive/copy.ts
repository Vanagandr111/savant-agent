/** RU/EN copy for the native Archive workspace (kept local to the page). */

export interface ArchiveCopy {
  title: string
  subtitle: string
  scan: string
  scanPathPlaceholder: string
  scanStart: string
  scanCancel: string
  scanRunning: string
  scanDone: string
  scanError: string
  force: string
  refresh: string
  searchPlaceholder: string
  allCores: string
  graph: string
  tree: string
  cores: string
  note: string
  newNote: string
  sessions: string
  memory: string
  librarian: string
  trash: string
  save: string
  saving: string
  saved: string
  reviewed: string
  reviewedOn: string
  reviewedOff: string
  move: string
  movePlaceholder: string
  rewriteLinks: string
  delete: string
  deleteConfirm: string
  restore: string
  backlinks: string
  outlinks: string
  wikilinks: string
  emptyGraph: string
  emptyNote: string
  emptyTree: string
  emptyTrash: string
  virtualNote: string
  subjects: string
  days: string
  recentSessions: string
  openSession: string
  memoryAudit: string
  memoryNotes: string
  userProfile: string
  pending: string
  noEntries: string
  logLines: string
  stage4Button: string
  stage4Hint: string
  slug: string
  category: string
  core: string
  titleField: string
  bodyField: string
  create: string
  cancel: string
  conflictHint: string
  unresolved: string
  errorPrefix: string
  categories: Record<string, string>
}

const EN: ArchiveCopy = {
  title: 'Archive',
  subtitle: 'Native memory vault · _core + sub-cores · FTS5 graph',
  scan: 'Scan project',
  scanPathPlaceholder: 'Project root path (or leave empty with a core slug)',
  scanStart: 'Start scan',
  scanCancel: 'Cancel',
  scanRunning: 'Scanning project…',
  scanDone: 'Scan finished',
  scanError: 'Scan failed',
  force: 'Force refresh',
  refresh: 'Refresh',
  searchPlaceholder: 'Filter graph / notes…',
  allCores: 'All cores',
  graph: 'Graph',
  tree: 'Tree',
  cores: 'Cores',
  note: 'Note',
  newNote: 'New note',
  sessions: 'Sessions',
  memory: 'Memory',
  librarian: 'Librarian',
  trash: 'Trash',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved',
  reviewed: 'Reviewed',
  reviewedOn: 'Reviewed: on',
  reviewedOff: 'Reviewed: off',
  move: 'Move / rename',
  movePlaceholder: 'cores/<core>/wiki/<category>/<slug>.md',
  rewriteLinks: 'Rewrite inbound [[links]]',
  delete: 'Delete',
  deleteConfirm: 'Confirm delete',
  restore: 'Restore',
  backlinks: 'Backlinks',
  outlinks: 'Outlinks',
  wikilinks: 'Insert wikilink',
  emptyGraph: 'No Archive notes yet',
  emptyNote: 'Select a note in the graph or tree, or create a new one.',
  emptyTree: 'Archive is empty. Run a project scan to onboard it.',
  emptyTrash: 'Trash is empty.',
  virtualNote: 'Read-only virtual slice from state.db — no .md writes.',
  subjects: 'Subjects',
  days: 'Daily logs',
  recentSessions: 'Recent sessions',
  openSession: 'Open session',
  memoryAudit: 'Persistent Memory audit (read-only)',
  memoryNotes: 'Agent notes (MEMORY.md)',
  userProfile: 'User profile (USER.md)',
  pending: 'Pending writes',
  noEntries: 'No entries.',
  logLines: 'LOG.md',
  stage4Button: 'Stage 4',
  stage4Hint: 'Librarian actions (ingest / file-back / lint) ship in Stage 4.',
  slug: 'Slug',
  category: 'Category',
  core: 'Core',
  titleField: 'Title',
  bodyField: 'Body (Markdown)',
  create: 'Create',
  cancel: 'Cancel',
  conflictHint: 'Note changed on disk (409). Reload the note before saving.',
  unresolved: 'Unresolved',
  errorPrefix: 'Error',
  categories: {
    entities: 'Entities',
    decisions: 'Decisions',
    gotchas: 'Gotchas',
    concepts: 'Concepts',
    patterns: 'Patterns',
    identity: 'Identity'
  }
}

const RU: ArchiveCopy = {
  title: 'Архив',
  subtitle: 'Нативная вечная память · _core + субядра · FTS5-граф',
  scan: 'Сканировать проект',
  scanPathPlaceholder: 'Путь к корню проекта (или оставьте пустым и укажите slug субядра)',
  scanStart: 'Запустить скан',
  scanCancel: 'Отмена',
  scanRunning: 'Сканирую проект…',
  scanDone: 'Скан завершён',
  scanError: 'Ошибка сканирования',
  force: 'Пересканировать принудительно',
  refresh: 'Обновить',
  searchPlaceholder: 'Фильтр графа / заметок…',
  allCores: 'Все ядра',
  graph: 'Граф',
  tree: 'Дерево',
  cores: 'Ядра',
  note: 'Заметка',
  newNote: 'Новая заметка',
  sessions: 'Сессии',
  memory: 'Память',
  librarian: 'Библиотекарь',
  trash: 'Корзина',
  save: 'Сохранить',
  saving: 'Сохранение…',
  saved: 'Сохранено',
  reviewed: 'Проверено',
  reviewedOn: 'Проверено: да',
  reviewedOff: 'Проверено: нет',
  move: 'Переместить / переименовать',
  movePlaceholder: 'cores/<ядро>/wiki/<категория>/<slug>.md',
  rewriteLinks: 'Переписать входящие [[ссылки]]',
  delete: 'Удалить',
  deleteConfirm: 'Подтвердить удаление',
  restore: 'Восстановить',
  backlinks: 'Входящие ссылки',
  outlinks: 'Исходящие ссылки',
  wikilinks: 'Вставить wikilink',
  emptyGraph: 'В Архиве ещё нет заметок',
  emptyNote: 'Выберите заметку в графе или дереве — или создайте новую.',
  emptyTree: 'Архив пуст. Запустите скан проекта, чтобы он появился.',
  emptyTrash: 'Корзина пуста.',
  virtualNote: 'Виртуальный срез из state.db только для чтения — без записи .md.',
  subjects: 'Темы',
  days: 'Дни',
  recentSessions: 'Недавние сессии',
  openSession: 'Открыть сессию',
  memoryAudit: 'Аудит вечной памяти (только чтение)',
  memoryNotes: 'Заметки агента (MEMORY.md)',
  userProfile: 'Профиль пользователя (USER.md)',
  pending: 'Ожидающие записи',
  noEntries: 'Записей нет.',
  logLines: 'LOG.md',
  stage4Button: 'Этап 4',
  stage4Hint: 'Действия Библиотекаря (ingest / file-back / lint) появятся на Этапе 4.',
  slug: 'Slug',
  category: 'Категория',
  core: 'Ядро',
  titleField: 'Заголовок',
  bodyField: 'Текст (Markdown)',
  create: 'Создать',
  cancel: 'Отмена',
  conflictHint: 'Заметка изменилась на диске (409). Перезагрузите её перед сохранением.',
  unresolved: 'Неразрешённая',
  errorPrefix: 'Ошибка',
  categories: {
    entities: 'Сущности',
    decisions: 'Решения',
    gotchas: 'Грабли',
    concepts: 'Концепции',
    patterns: 'Паттерны',
    identity: 'Идентичность'
  }
}

export function archiveCopy(locale: string): ArchiveCopy {
  return String(locale || '').toLowerCase().startsWith('ru') ? RU : EN
}
