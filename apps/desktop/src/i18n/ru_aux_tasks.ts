import type { AuxTaskCopyMap } from './types_aux_tasks'

export const ruAuxTasks: AuxTaskCopyMap = {
  vision: { label: 'Зрение', hint: 'Анализ изображений' },
  compression: { label: 'Сжатие', hint: 'Компрессия контекста' },
  approval: { label: 'Одобрение', hint: 'Умное авто-одобрение' },
  mcp: { label: 'MCP', hint: 'Маршрутизация MCP-инструментов' },
  title_generation: { label: 'Ген. заголовка', hint: 'Заголовки сеансов' },
  voice_chat: { label: 'Голосовой чат', hint: 'Ответы в голосовом режиме' },
  curator: { label: 'Куратор', hint: 'Просмотр использования навыков' },
  atlas_librarian: { label: 'Атлас: Библиотекарь и ИИ-гид', hint: 'Ingest, lint, evolve и ИИ-гид по базе' },
  atlas_translator: { label: 'Атлас: Переводчик заметок', hint: 'Перевод заметок EN/RU с delta-кэшем' }
}
