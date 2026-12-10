import type { TranslationOverrides } from './define-locale'

const resultWord = (count: number) => {
  const n = Math.abs(count) % 10
  const nn = Math.abs(count) % 100

  return n === 1 && nn !== 11 ? 'результат' : n >= 2 && n <= 4 && (nn < 12 || nn > 14) ? 'результата' : 'результатов'
}

export const ruCatalog = {
  add: 'Добавить',
  added: 'Добавлено',
  discover: 'Открывайте новое',
  featured: 'Рекомендуемые',
  explorePlugins: 'Обзор плагинов',
  exploreSkills: 'Обзор навыков',
  mostStarred: 'Больше всего звёзд',
  newest: 'Новинки',
  recentlyUpdated: 'Недавно обновлённые',
  mostUsed: 'Часто используемые',
  relevance: 'Релевантность',
  updateAvailable: 'Обновление',
  updatesAvailable: (count: number) => `Обновления · ${count}`,
  alphabetical: 'Название',
  sortBy: 'Сортировать по',
  seeAll: 'Показать все',
  related: 'Похожие',
  tags: 'Теги',
  screenshots: 'Снимки экрана',
  listView: 'Список',
  cardView: 'Карточки',
  installTitle: (name: string) => `Установить «${name}»?`,
  installDescription: 'Навык будет доступен в новых сессиях. Устанавливайте только из источников, которым доверяете.',
  installTo: 'Установить в',
  thisComputer: 'Этот компьютер',
  installing: 'Установка…',
  installComplete: (name: string) => `«${name}» установлен`,
  destinationChanged: 'Место установки изменилось. Закройте диалог и снова откройте ссылку установки.',
  install: 'Установить',
  installed: 'Установленные',
  searchSkills: 'Поиск навыков',
  searchCategories: 'Поиск категорий',
  noCategoryMatches: (query: string) => `Нет категорий, соответствующих «${query}».`,
  clearSearch: 'Очистить поиск',
  showAllCategories: (count: number) => `Показать все (${count})`,
  searchPlugins: 'Поиск плагинов',
  allSources: 'Все источники',
  allCategories: 'Все категории',
  about: 'Описание',
  author: 'Автор',
  source: 'Источник',
  category: 'Категория',
  version: 'Версия',
  platforms: 'Платформы',
  requires: 'Требования',
  tools: 'Инструменты',
  hooks: 'Хуки',
  middleware: 'Промежуточное ПО',
  commands: 'Команды',
  license: 'Лицензия',
  addedDate: 'Добавлено',
  updatedDate: 'Обновлено',
  repository: 'Репозиторий',
  documentation: 'Документация',
  noResults: 'Совпадений нет',
  tryAnother: 'Попробуйте другой запрос или сбросьте фильтры.',
  clearFilters: 'Сбросить фильтры',
  filters: 'Фильтры',
  loadFailed: 'Не удалось загрузить каталог',
  retry: 'Попробовать снова',
  more: 'Показать ещё',
  pinned: 'Проверенный коммит',
  snapshotHint: 'Из каталога Savant. При просмотре нет обращений к исходным репозиториям.',
  installHint: 'Проверьте исходный код перед установкой. Изменения применяются к новым сессиям.',
  results: (count: number) =>
    `${count.toLocaleString('ru')} ${resultWord(count)}`,
  back: 'Назад к результатам',
  tier: 'Уровень',
  previousSlide: 'Предыдущий слайд',
  nextSlide: 'Следующий слайд',
  slideOf: (index: number, count: number) => `${index} из ${count}`,
  tierLabels: { official: 'Официальный', verified: 'Проверенный', community: 'Сообщество' },
  tiers: {
    official: { title: 'Официальные плагины', blurb: 'Созданы и поддерживаются Savant agent.' },
    verified: {
      title: 'Проверенные плагины',
      blurb: 'От компании-разработчика интеграции, проверены Savant agent.'
    }
  },
  moreToExplore: 'Ещё в каталоге',
  moreToExploreBlurb: 'Меньшие разделы каталога — всё в одном месте.',
  skillsFor: (category: string) => `Навыки для «${category.toLowerCase()}».`,
  discoverKind: (kind: string) => `Откройте: ${kind}`,
  developer: {
    heading: 'Режим разработчика',
    title: 'Создавайте для Savant',
    pitch: 'Создали инструмент, подключение, плагин или мод?',
    pitchFollowUp: 'Хотите, но не знаете как?',
    submit: 'Отправить мод',
    docs: 'Документация разработчика'
  },
  toolsets: {
    mostUsed: 'Часто используемые',
    mostUsedBlurb: 'Тулсеты, которые Savant использует чаще всего в этом профиле.',
    essentials: 'Основное',
    essentialsBlurb: 'На чём держится большая часть работы в Savant.',
    toolCount: (count: number) => {
      const n = Math.abs(count) % 10
      const nn = Math.abs(count) % 100
      const word = n === 1 && nn !== 11 ? 'инструмент' : n >= 2 && n <= 4 && (nn < 12 || nn > 14) ? 'инструмента' : 'инструментов'
      return `${count} ${word}`
    },
    callCount: (count: string, calls: number) => {
      const n = Math.abs(calls) % 10
      const nn = Math.abs(calls) % 100
      const word = n === 1 && nn !== 11 ? 'вызов' : n >= 2 && n <= 4 && (nn < 12 || nn > 14) ? 'вызова' : 'вызовов'
      return `${count} ${calls} ${word}`
    },
    themes: {
      work: {
        label: 'Просмотр, работа и автоматизация',
        blurb: 'Управление браузером и рабочим столом, файлы, код и расписание задач.'
      },
      create: {
        label: 'Смотреть, слушать и создавать',
        blurb: 'Просмотр изображений и видео, расшифровка речи и создание медиа.'
      },
      recall: {
        label: 'Память и знания',
        blurb: 'Что помнит Savant, и какие навыки и истории он может искать.'
      },
      connect: {
        label: 'Связь и подключения',
        blurb: 'Аккаунты, другие агенты, умный дом и поиск вне интернета.'
      },
      more: {
        label: 'Ещё инструменты',
        blurb: 'Всё остальное, что этот профиль может включить.'
      }
    }
  },
} satisfies TranslationOverrides['catalog']

export const ruSkillDeepLink = {
  installTitle: (name: string) => `Установить «${name}»?`,
  installDescription: 'Навык будет доступен в новых сессиях. Устанавливайте только из источников, которым доверяете.',
  installTo: 'Установить в',
  thisComputer: 'Этот компьютер',
  installing: 'Установка…',
  installComplete: (name: string) => `«${name}» установлен`,
  destinationChanged: 'Место установки изменилось. Закройте диалог и снова откройте ссылку установки.',
  installed: 'Установленные',
  source: 'Источник'
} satisfies TranslationOverrides['skillDeepLink']
