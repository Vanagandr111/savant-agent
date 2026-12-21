# Savant

Плагин-провайдер Hermes и встроенный провайдер Savant: в `/model` одна модель `quasar-v0.2`,
а внутри — скрытая лестница уровней. Роутер выбирает уровень один раз на сообщение
юзера, дальше ход идёт в выбранной модели. Контекст, тулы и стрим проходят через ядро
Hermes без изменений.

В сборке Savant модели лестницы — секретные модели Portal (`quasar-main` поверх pulsar-v0.2,
`quasar-subagent` поверх deepseek-v4.1-flash; через `custom` / `client.subagent.bond`),
роутер — `quasar-zero` через System One (`/v1/systemone`). Эти три id не публикуются
в `/v1/models` и не показываются среди обычных моделей — только внутри плагина.

## Что внутри

| Файл | Роль |
|---|---|
| `__init__.py` | профиль провайдера `savant` (регистрация в Hermes) |
| `savant_core.py` | роутер, кэш решений, режимы plan/grill, проброс в реальный провайдер |
| `savant.yaml` | уровни, модель-роутер, режимы — правится на месте |
| `planning/plan.md` | протокол режима plan (официальный `/plan`) |
| `planning/grill.md` | протокол режима grill (адвокатский разбор проекта) |
| `plugin.yaml` | метаданные для `hermes plugins` |

## Установка на чистый Hermes

```bash
# 1. каталог плагина
cp -r savant "$HERMES_HOME/plugins/model-providers/"

# 2. подставить свои модели и провайдера
$EDITOR "$HERMES_HOME/plugins/model-providers/savant/savant.yaml"

# 3. включить. Без этого шага шлюз отвечает Unknown provider 'savant'
hermes plugins enable savant          # если уже включён: disable, потом enable

# 4. дать пикеру «настроенные учётные данные». Без этого шага в /model
#    строка Savant не появится: пикер фильтрует провайдеры по наличию ключа,
#    а Savant ключу не нужен (см. pitfall в скилле hermes-provider-plugins)
hermes auth add savant --type api-key --api-key <любое-значение> --label "Savant (internal)"

# 5. проверить
hermes plugins validate savant        # предупреждения о приватных импортах — не ошибки
hermes model                          # в списке одна модель: Savant
```

**Уже запущенному шлюзу просто скопированный каталог не виден.** Принудительный
перескан даёт пара `hermes plugins disable savant` → `hermes plugins enable savant`:
шлюз перечитывает плагины и подхватывает model-provider, рестарт не нужен.
Проверено: после enable `hermes chat --provider savant --model quasar-v0.2` отвечает.

**Та же пара нужна после любой правки кода плагина** — иначе шлюз продолжает
работать на старом `savant_core` (ядро сбрасывает пакет, а `savant_core` загружен
как верхнеуправляемый модуль; `__init__.py` перечитывает его через `importlib.reload`).
Если `disable` упал с `WinError 5` (config.yaml занят другим процессом) — просто
повтори `enable`, без него провайдер недоступен и шлюз отвечает `Unknown provider`.

Новый профиль = тот же шаг 1 (`hermes -p <профиль> ...`), плагин живёт внутри профиля.

Через git: положить каталог в репозиторий и ставить `hermes plugins install <repo>`
(нужен `plugin.yaml` с `kind: model-provider`).

## savant.yaml

```yaml
provider: custom             # Savant Portal: custom -> client.subagent.bond/v1
default_level: base
router:
  model: quasar-zero         # System One decision-модель Portal
  protocol: systemone
  endpoint: https://client.subagent.bond/v1/systemone
  lookback: 6
  timeout: 20
  fallback_level: base
levels:
  life:  {model: quasar-subagent, effort: high}                      # бытовые вопросы
  easy:  {model: quasar-main}                                        # тривиалки
  base:  {model: quasar-main, reference: quasar-subagent,
          reference_effort: low, reference_timeout: 20}              # + советник
  fast:  {model: quasar-subagent}                                    # скорость
  plus:  {model: quasar-main, reference: quasar-subagent,
          reference_effort: low, reference_timeout: 60}              # + советник
  ultra: {model: quasar-main, reference: quasar-subagent,
          reference_effort: high, effort: max,
          reference_timeout: 90}                                     # мышление на максимум
reference_timeout: 25   # запасной, если у ступени свой не задан
```

Секретные id `quasar-main`, `quasar-subagent`, `quasar-zero` в обычные каталоги/списки
моделей не добавляются; наружу отдаётся только `quasar-v0.2`.

- `reference` — модель-советник: её ответ добавляется в сообщение рабочей модели.
- `reference_effort` — её reasoning-уровень (`low` на base, `medium` на plus).
- `effort` — reasoning-уровень самой рабочей модели.
- Файл перечитывается по mtime, правки без перезапуска.

## Как выбирается уровень

1. Первый вызов хода (последнее сообщение `role: user`) — роутинг.
2. Триггеры: `#quasar:<уровень>` задаёт уровень, `/lplan` и `/grill-me` задают режим.
   Больше правила ничего не решают.
3. Всё остальное решает jev-1.14 через System One: видит хвост диалога, вложения
   и пометку о вызовах тулов, возвращает уровень и режим.
4. Отказ роутера — `fallback_level`.
5. Решение кэшируется по ключу хода: все tool-вызовы идут в выбранную модель.
6. Смена уровня в середине хода запрещена, иначе рвётся логика тулов.

Принудительный уровень на одно сообщение: начни строку с `#quasar:ultra` (или `easy`,
`base`, `fast`, `plus`).

## Режимы

- `plan` (лёгкие задачи) — в последнее user-сообщение добавляется протокол официального
  `/plan`: только план в `.hermes/plans/`, ничего не выполнять.
- `grill` (большие проекты) — протокол grill-me: раунды вопросов по дереву решений
  с рекомендациями, потом синтез, код только после «вперёд».
- `none` — обычная работа.

Директива добавляется по маркеру `[quasar:plan]` / `[quasar:grill]`, поэтому повторные
tool-вызовы хода не дублируют текст и не рвут кэш промпта.

## Советник (`reference`)

Советник получает **нормализованную историю**, а не сырые сообщения агента
(`advisor_messages()`, по образцу `_reference_messages()` из `moa_loop.py`):

- system-промпт с инструкциями вызывать тулы выкидывается — у советника тулов нет;
- `assistant.tool_calls` → текст `[tool call: имя аргументы]`;
- `role: tool` → вплетается в реплику ассистента как `[tool result: ...]`, превью 1500 символов;
- последнее сообщение всегда `user`, иначе строгие провайдеры ругаются;
- картинки → `[изображение]`.

Свою вставку режима он получает первой строкой system:

```
[режим: советник]
Ты — советник основной модели. Ты НЕ выполняешь задачу и НЕ отвечаешь юзеру.
...
```

Что происходит в ходе:
1. Рабочей модели отдают сообщения с `[quasar:ref]` в конце: текст совета.
2. Совет зовётся один раз на ход, дальше переиспользуется по ключу хода.
   Пустой совет (ошибка) тоже кэшируется — повторных вызовов на тулы нет.
3. Таймаут берётся у ступени (`reference_timeout`: base 35, plus 65, ultra 120),
   общий `reference_timeout: 25` — только запасной. Дольше таймаута — ход без совета.
4. Потолок текста — `advisor_max_chars` по ступеням (base 3000, plus 8000, ultra 12000);
   при обрезке в конец добавляется `…[обрезано]`.
5. Статус советника (`ok` / `truncated` / `fallback`), время и длина пишутся в
   состояние хода — их показывает дебаг-строка.
6. `reference_effort` уходит провайдеру как `reasoning_effort` (`low`, `medium`, `high`).

Проверено живым вызовом: советник ушёл в `deepseek-v4.1-flash` с `timeout=25` и
`reasoning_effort=medium`, рабочая модель `mimo-v2.6-flash` получила блок `[quasar:ref]`.

## Дебаг-строка (`debug_badge`)

Флаг в `savant.yaml`, по умолчанию `false`. При `true` в конец ответа ассистента
дописывается одна строка:

```
[quasar] tier=plus src=jev(0.97) mode=grill(rule) adv=ok(med) 1420ms 812ch model=mimo-v2.6-flash effort=-
```

- `tier` — выбранная ступень (`easy`/`base`/`fast`/`plus`/`ultra`);
- `src` — кто выбрал уровень: `jev(0.97)` (уверенность), `rule` (команда),
  `forced` (`#quasar:...`), `fallback`;
- `mode` — режим и кто его выбрал: `grill(rule)` значит режим задала команда;
- `adv` — советник: статус и её effort (`ok(med)`, `truncated(low)`, `fallback(high)`)
  плюс время и длина; `cached` — совет взят из кэша хода, повторного вызова не было;
  `-` — у ступени нет советника;
- `model` и `effort` — рабочая модель и её уровень мышления.

Правила выдачи бейджа:
- только финальному тексту: промежуточные ответы с `tool_calls` бейдж не получают;
- в стриме он дописывается в последний content-чанк, usage-чанк без `choices`
  не трогается, остальной вывод не задерживается;
- перед отправкой следующего хода строка вырезается из всех прошлых
  assistant-сообщений вместе с добавленным переносом (`strip_badges()`),
  чтобы модели не копировали её и не сбивался KV-кэш.

## Что не делает Savant

- Не обучается. Роутер — правила плюс decision-модель jev-1.14.
- Не меняет поведение тулов: апрувы, стрим и сжатие контекста остаются ядру Hermes.
- Не поддерживает `codex_responses` / `anthropic_messages` у целевого провайдера
  (только `chat_completions`). Если провайдер ведёт модель по другому проводу,
  Savant берёт базовый адрес профиля и разговаривает по chat-протоколу.

## Роутер: jev-1.14 и протокол System One

`jev-1.14` — decision-модель System One (TypeSafe AI). Она не генерирует текст:
принимает `state` плюс типизированные вопросы и возвращает вероятности.

- Endpoint: `https://opencode.ai/inference/go/systemone/v1/systemone`
- Тело: `{"model": "jev-1.14", "state": "...", "questions": {...}}`
- Вопросы роутера: `level` (choice, пять уровней) и `mode` (choice, plan/grill/none)
- Ответ: `answers.level.choice` + `answers.mode.choice`
- Три стандартных протокола (`/chat/completions`, `/messages`, `/responses`)
  отклоняются с `400 ModelProtocolUnsupported` — это нормально, у неё свой провод.
- Заголовки: `Authorization`, `User-Agent: curl/8.7.1`, `x-opencode-*` из config.yaml.

Если `router.protocol` не `systemone`, Savant использует обычный чат-вызов
(`llm_route`) — роутером можно поставить любую дешёвую чат-модель.

## Известная проблема: `hermes chat --provider savant`

CLI-команда `hermes chat --provider savant -m quasar-fast` отвечает
`Unknown provider 'savant'`, хотя в том же процессе плагин загружается:
через 3 секунды после импорта `savant` виден и в `list_providers()`, и в
`PROVIDER_REGISTRY`, ошибок загрузки нет. То есть ворота `--provider`
срабатывают раньше, чем подхватывается пользовательский плагин провайдера.

Что проверено:
- `hermes auth status savant` → `savant: logged in` (CLI провайдер знает).
- `hermes plugins list` → `savant enabled (user)`.
- `get_provider_profile("savant")` в чистом процессе → профиль есть.
- Путь клиента (роутер, уровни, директивы, живые вызовы) работает.

Обход: путь через шлюз (обычные чаты) либо добавить строку в `config.yaml`:

```yaml
providers:
  savant:
    base_url: https://savant.invalid/v1
    key_env: SAVANT_API_KEY
    enabled: true
```

После этого `--provider savant` проходит по ранней ветке резолва, а клиент
всё равно берётся из плагина (`create_client` ищется по имени провайдера).

## Тесты

```bash
python tests/test_savant.py
```
