# Codex Control Plane MCP

[English](README.md) | Русский

<!-- mcp-name: io.github.aresyn/codex-control-plane-mcp -->

[![Node.js](https://img.shields.io/badge/Node.js-24.2%2B-green.svg)](https://nodejs.org/)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![MCP](https://img.shields.io/badge/MCP-stdio-green.svg)](docs/API_CONTRACT.md)

Надежное управление Codex Desktop для долгих задач.

В общем репозитории Codex workspace команду `gpt-repo delegate run 'задача'`
можно запускать из рабочего дерева Git без регистрации в MCP. Настройка CLI
и команда `gpt-repo plane worker` описаны в корневом README. Ниже приведены
инструкции для автономного MCP-сервера.

`codex-control-plane-mcp` превращает Codex Desktop и `codex-app-server` в
durable worker, которым MCP-клиент может управлять без хрупкой синхронной
связки. Клиент отправляет задачу, сразу получает `operationId` или `workflowId`,
читает статус, утверждает Plan Mode при необходимости и забирает финальный
отчет.

Сервер берет на себя то, что обычно ломает тонкие wrapper-проекты: запуск
app-server, создание threads и turns, retry safety, защиту от дублей, Plan Mode,
approvals, локальную историю, диагностику и repair.

Сервер подходит локальным orchestrators, которым нужно запускать долгие задачи
Codex Desktop и не держать MCP-вызов открытым часами.

## Коротко

```text
MCP client / orchestrator
  -> отправить задачу или стартовать Plan Mode workflow
  <- сразу получить operationId или workflowId
  -> poll статуса
  -> ответить на approvals или утвердить план
  <- прочитать final report, diagnostics, threadId и turnId
```

Контракт простой:

- без многочасовых MCP-вызовов;
- без дублирующих Codex turns после retry клиента;
- без слепого fire-and-forget submit;
- локальная SQLite-запись операций, workflows, turns, hooks и diagnostics.

## Почему не вызвать Codex напрямую?

| Возможность | Тонкий Codex wrapper | Codex Control Plane MCP |
|---|---:|---:|
| Многочасовые задачи | blocking / fragile | durable async operation |
| Восстановление после timeout клиента | вручную | retry-safe `client_request_id` |
| Защита от дублей turn | нет | active prompt detection |
| Plan Mode workflow | вручную через UI | pollable workflow state |
| Approvals и вопросы | blocking / opaque | pending interactions API |
| Восстановление после restart | ad hoc | persisted operation state |
| Диагностика | только logs | health, diagnostics, repair tools |

Более подробное сравнение с тонкими wrappers есть в
[docs/THIN_WRAPPERS.md](docs/THIN_WRAPPERS.md).

## Текущая поддержка

- Полный live target: Windows с Codex Desktop и `codex-app-server`.
- CI проверяет сервер на локальных тестовых данных и проверяет протокол
  на Linux и Windows без вызовов реальных моделей. macOS в CI не входит.
- Local-first: сервер не предназначен для публикации как открытый network service.

## Модель безопасности

Это local-first control plane для доверенных окружений Codex Desktop.

Не выставляйте его в сеть без authentication.

Рекомендуемая позиция для первого запуска:

- используйте `read-only` для недоверенных репозиториев;
- используйте `on-request` approval при проверке новых workflows;
- если разрешениями управляет MCP, он повышает sandbox Plan Mode с
  `read-only` до `workspace-write` и показывает это в статусе. В режиме
  наследования разрешений этого не происходит;
- держите `state/`, `logs/`, `.env` и `.codex/` приватными.

## Что умеет сервер

- Durable async queue для write-операций Codex.
- Retry-safe обработка `client_request_id`.
- Поиск активных дублей prompt.
- SQLite leases и heartbeats для конкурирующих MCP-процессов.
- Восстановление после рестарта MCP во время `thread/start` или `turn/start`.
- Durable `turn/steer`, чтобы добавить контекст в активный turn без второго turn.
- Durable `thread/fork`, чтобы ответвить существующий thread, с первым сообщением или без него.
- Plan Mode workflows: план, polling, approve, execution, финальный отчет.
- Runtime floor для Plan Mode при управлении разрешениями из MCP:
  `workspace-write`. Если MCP повысил `read-only`, статус содержит
  `runtimePolicyAdjusted`.
- Code review workflows через app-server `review/start`, polling и сохранение итогового отчета.
- Structured final reports через `output_schema`.
- Thread lifecycle tools для archive, unarchive и pollable compaction.
- Workflow goal sync с Codex Desktop thread goals.
- Image и local image inputs для turns, которые стартуют через `turn/start`.
- Pending approvals и вопросы как pollable MCP state.
- Interrupt turns по `threadId`/`turnId`, `operationId` или `workflowId`.
- Runtime inventory: модели, permission profiles, sandbox readiness, hooks, skills, provider features, account status, usage bands, rate-limit state и поддерживаемые app-server methods.
- Health checks, diagnostics, issue analysis и dry-run repairs.
- Собственная hook history в SQLite для поиска, summaries и fallback reads.
- Журнал progress events из app-server: deltas, warnings, model reroutes и token usage.
- Structured MCP errors, с которыми automation code может работать напрямую.

Запись и управление в Codex идут через `codex-app-server`. Сервер не пишет во
внутренние SQLite-базы Codex и не меняет transcript-файлы Codex.

## Установка

Сервер написан на TypeScript и работает на **Node.js 24.2.0 или новее**.
Он использует встроенный SQLite и не требует дополнительных npm-пакетов
для запуска. Для сборки возьмите актуальную версию Node 24 с Corepack.
В корне рабочего пространства выполните:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
cd control-plane
```

Далее команды выполняются из `control-plane/`. Для общего CLI соберите
также Bridge, как описано в [корневом README](../README.md). Для реальных
задач отдельно установите и настройте Codex или Pi.

### Приватный пакет и автономная установка

Пакет приватный. [CI](../.github/workflows/ci.yml) собирает архив в формате
npm и не публикует его в реестре. После настройки можно собрать архив вручную:

```powershell
corepack pnpm pack --out ./dist/control-plane.tgz
```

Скопируйте архив на компьютер с установленными Node.js и npm. В каталоге
с файлом `control-plane.tgz` выполните:

```powershell
npm install --prefix "$HOME\tools\control-plane" --offline --no-audit --no-fund ./control-plane.tgz
```

Пять команд доступны в `$HOME\tools\control-plane\node_modules\.bin`.
Можно запускать их и напрямую через Node. Для установленного пакета пути
в таблице указаны относительно `$HOME\tools\control-plane\node_modules\codex-control-plane-mcp`.

| Установленная команда | Запуск через Node |
| --- | --- |
| `codex-control-plane-mcp` | `node dist/server.js` |
| `codex-control-plane-mcp-worker` | `node dist/worker.js` |
| `codex-control-plane-mcp-local` | `node dist/local_cli.js` |
| `codex-control-plane-mcp-admin` | `node dist/admin.js` |
| `codex-control-plane-mcp-hooks` | `node dist/hook_installer.js` |

### Переход с предыдущей версии

1. Дождитесь завершения активных задач, остановите старые рабочие процессы
   и MCP-клиенты. Сделайте резервную копию базы SQLite. Не запускайте обе
   реализации одновременно с одной очередью.
2. Сохраните прежние значения `CODEX_HOME`, абсолютный путь `CODEX_MCP_STATE_DB`,
   разрешения на проекты и режим управления доступом. Node открывает существующую
   базу без конвертации. Храните её и журналы в закрытом каталоге с правом записи
   за пределами каталога установки.
3. Замените пути к старым исполняемым файлам (в том числе из `.venv`) в
   клиентах и службах. Уберите устаревшие переопределения `CODEX_WORKSPACE_PLANE_BIN`.
   Переустановите хуки для той же базы, затем перезапустите Codex и worker.
4. Вызовите `codex_get_worker_status` и проверьте состояние операций по прежним
   идентификаторам. Не отправляйте задачи повторно из-за перезапуска процесса.

При первом запуске в таблицу ходов, записанных хуками, добавляется поле
пути проекта. Старые записи остаются доступны в автономной истории, но при
привязке к проекту не подтверждают завершение хода: с тех пор рабочий каталог
ветки диалога мог измениться.

## Конфигурация MCP-клиента

Чтобы вывести конфигурацию автономного сервера **без установки хуков**:

```powershell
node dist/admin.js print-config --state-db "$HOME\.codex-control-plane\state.sqlite3" --projects-root "$HOME\Projects"
```

В сгенерированной конфигурации команда `codex-control-plane-mcp` ищется в `PATH`.
Для запуска из репозитория или если клиент не поддерживает обёртки npm, укажите
Node и абсолютный путь к JavaScript-файлу. Замените пути в примере своими:

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\tools\\codex-workspace\\control-plane\\dist\\server.js"],
      "env": {
        "CODEX_PROJECTS_ROOT": "C:\\Users\\you\\Projects",
        "CODEX_ALLOWED_ROOTS": "C:\\Users\\you\\Projects",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log"
      }
    }
  }
}
```

См. [примеры настройки MCP](examples/mcp-client-configs.md) для Claude Desktop,
Cursor, клиентов VS Code, установленного пакета и центрального worker.

## Центральный worker

`inline` остается режимом по умолчанию: один MCP-процесс может и принимать, и
исполнять операции. Для сценариев с несколькими MCP-клиентами лучше включить
центральный worker.

Рекомендуемая локальная схема:

- все MCP clients используют общий `CODEX_HOME` и общий `CODEX_MCP_STATE_DB`;
- MCP-клиенты запускаются с `CODEX_MCP_EXECUTION_MODE=client`;
- один долгоживущий `codex-control-plane-mcp-worker` владеет
  `codex-app-server`, leases, slots и resource locks;
- clients вызывают `codex_submit_task` и читают status. Они не исполняют queued
  operations сами.

Запустите worker с той же конфигурацией, что у клиентов (замените пути):

```powershell
$env:CODEX_MCP_EXECUTION_MODE = "worker"
$env:CODEX_MCP_STATE_DB = "$HOME\.codex-control-plane\state.sqlite3"
$env:CODEX_CONTROL_PLANE_MCP_LOG = "$HOME\.codex-control-plane\worker.log"
$env:CODEX_PROJECTS_ROOT = "$HOME\Projects"
$env:CODEX_ALLOWED_ROOTS = $env:CODEX_PROJECTS_ROOT
node dist/worker.js
```

Безопасный режим наблюдения перед переключением gateway:

```powershell
node dist/worker.js --observe
```

Дефолтные лимиты:

```text
CODEX_MCP_MAX_ACTIVE_TURNS_GLOBAL=4
CODEX_MCP_MAX_ACTIVE_TURNS_PER_PROJECT=3
CODEX_MCP_MAX_ACTIVE_TURNS_PER_AGENT=3
CODEX_MCP_MAX_ACTIVE_TURNS_PER_THREAD=1
CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT=1
CODEX_MCP_MAX_APP_SERVER_PENDING_REQUESTS=8
```

Для write-turns в одном проекте передавайте `resource_keys` в
`codex_submit_task`. Без них `workspace-write` и `danger-full-access` берут
широкий project write lock. Для параллельной записи задайте
`CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT` больше 1 и используйте
непересекающиеся ключи. Каждый write-turn занимает один слот независимо от числа ключей.

Новые status tools:

- `codex_get_worker_status`
- `codex_get_queue_status`
- `codex_get_concurrency_status`
- `codex_get_worker_command_status`

`codex_get_operation_status` также возвращает `queueState`, `workerState`,
`slotState` и `resourceLockState`. У запущенного turn будет
`slotState.claimed=true` и `slotClaim` с worker id, типом слота и временем
захвата. `codex_get_queue_status` отдельно показывает queued work, running turn
operations, auxiliary operations, active turn slots и lock conflicts.

Если workflow ждет capacity, `codex_get_workflow_status` показывает состояние
вложенной operation в `workflowOperationQueueState`. При slot pressure будет
`nextRecommendedAction="wait_for_worker_slot"`, при конфликте write lock будет
`nextRecommendedAction="wait_for_resource_lock"`. Пока MCP возвращает одно из
этих действий, не создавайте новую operation для той же работы.

## Первоначальная настройка

Admin helper может напечатать более полный MCP client config, поставить hooks и
запустить protocol smoke:

```powershell
node dist/admin.js init --state-db "$HOME\.codex-control-plane\state.sqlite3" --projects-root "$HOME\Projects"
```

Команда выводит JSON-блок для MCP client config. Секреты и приватные prompts она
не печатает.

Можно поставить только Codex hooks:

```powershell
node dist/hook_installer.js install --state-db "$HOME\.codex-control-plane\state.sqlite3"
node dist/hook_installer.js status
node dist/hook_installer.js doctor
```

Installer делает backup `~/.codex/hooks.json`, мержит свои handlers с уже
существующими hooks, сохраняет `stateDb` абсолютным путем и пишет prompts,
видимый progress text агента, финальные ответы и turn status в MCP state DB.
Tool calls и command outputs по умолчанию не записываются. После установки или
изменения hooks перезапустите Codex.

При повторном запуске `install` обновляет распознанные старые обработчики
журнала. В конфигурации сохраняются абсолютные пути к Node и скрипту хука.
Если путь изменился, повторите установку. Отдельно проверьте собственные
обработчики, если они есть.

Для turns, запущенных через `codex-app-server`, сервер дополнительно зеркалирует
принятый prompt, видимые assistant messages и turn status в ту же SQLite history.
Так search и status reads остаются полезными даже тогда, когда app-server сам не
исполняет пользовательские hooks.

## Основные workflows

Durable submit задачи:

```text
codex_submit_task
  -> operationId
codex_get_operation_status(operationId)
  -> queued / running / waiting_for_approval / completed / failed
```

Используйте тот же `client_request_id`, когда клиент повторяет запрос после
transport timeout. Retry вернет существующую operation, а не создаст еще один
turn.

Для завершившихся задач проверьте `status` и
[`sessionResult`](docs/API_CONTRACT.md#session-results). Результат не обязан
содержать JSON-отчёт или финальное текстовое сообщение. Завершение без
результата даёт ошибку `no_session_result`.

При создании или продолжении чата Codex можно передать `model` и
`reasoning_effort` в `codex_submit_task`. Эти значения сохраняются в операции
и передаются Codex. Для пропущенных параметров действуют обычные настройки.
Выберите доступную модель: при ошибке подмена модели не выполняется.
Эти параметры не меняют режим наследования разрешений.

Передать скриншот или другое image evidence:

```text
codex_submit_task(
  operation_type="start_chat",
  message="Analyze this screen.",
  input_items=[
    {"type": "localImage", "path": ".\\screens\\error.png", "detail": "low"},
    {"type": "image", "url": "https://example.com/screenshot.png", "detail": "high"}
  ]
)
```

Image inputs работают только для operation types, которые стартуют новый turn:
`start_chat`, `send_message`, `execute_plan` и `fork_thread` с initial message.
MCP передает path или URL в `codex-app-server`, но в operation status и
diagnostics возвращает только безопасные metadata: type, detail, size,
extension и hashes. Binary image content, raw URLs и полные локальные image
paths не сохраняются в публичных status payloads.

Steer активного turn:

```text
codex_submit_task(operation_type="steer_turn", thread_id=..., expected_turn_id=..., message=...)
  -> operationId
codex_get_operation_status(operationId)
  -> следует за target turn до completed / failed / interrupted
```

Используйте `steer_turn` только пока target turn активен. Для завершенного
thread нужен обычный `send_message`.

Fork thread:

```text
codex_submit_task(operation_type="fork_thread", source_thread_id=...)
  -> operationId
codex_get_operation_status(operationId)
  -> completed, threadId=<forkedThreadId>
```

Сразу начать работу в fork:

```text
codex_submit_task(operation_type="fork_thread", source_thread_id=..., message=...)
  -> operationId
codex_get_operation_status(operationId)
  -> следует за первым turn в forked thread
```

Передавайте `client_request_id`, если fork request может быть повторен после
transport timeout. Без него каждый вызов считается новым fork request. `threadId`
в operation status означает forked thread; исходный thread лежит в
`forkState.sourceThreadId`.

Управление жизненным циклом thread:

```text
codex_archive_thread(thread_id)
  -> completed
codex_unarchive_thread(thread_id)
  -> completed
codex_start_thread_compaction(thread_id)
  -> actionId
codex_get_thread_compaction_status(actionId)
  -> running / completed / unknown_after_app_server_exit
```

Archive и unarchive работают как audit actions вокруг app-server
`thread/archive` и `thread/unarchive`. Они не запускаются, если в thread есть
активный turn или pending interaction. Compaction получает отдельный легкий
`actionId`, потому что `thread/compact/start` асинхронный. Public
`thread/delete` намеренно не открыт.

Запросить структурированный итоговый отчет:

```text
codex_submit_task(operation_type="start_chat", message=..., output_schema={...})
codex_approve_plan(workflowId, output_schema={...})
  -> operationId / executionOperationId
codex_get_operation_status(operationId)
codex_get_workflow_status(workflowId)
  -> finalReport.text + finalReport.structured
```

`output_schema` передается в app-server `turn/start`, а в status output хранится
hash этой schema. Object schema должна быть в strict-формате, который требует
Codex: `additionalProperties` должен быть `false`. MCP сохраняет финальное
assistant message как читаемый текст и парсит JSON object в
`finalReport.structured`, если Codex вернул валидный JSON. Обычный текстовый
ответ тоже остается рабочим и доступен в `finalReport.text`.

MCP не извлекает скрытый chain-of-thought и не сохраняет raw tool payloads или
command output в итоговых отчетах.

Plan Mode:

```text
codex_start_plan_workflow
  -> workflowId
codex_get_workflow_status(workflowId)
  -> wait_plan / review_plan / execute_plan
codex_approve_plan(workflowId)
  -> executionOperationId
codex_get_workflow_status(workflowId)
  -> finalReport
```

Когда разрешениями управляет MCP, у Plan Mode есть нижняя граница runtime
policy. Общий default: `read-only` и `on-request`. Но на Windows Plan Mode нужен
writable workspace. Если вызов или server default дают `read-only`, MCP передает в
`codex-app-server` режим `workspace-write` и возвращает `requestedSandbox`,
`effectiveSandbox` и `runtimePolicyAdjusted` в workflow и operation status.
В режиме наследования разрешения определяет Codex, а MCP их не повышает.

Передать цель workflow в Codex Desktop, если клиент явно ее задал:

```text
codex_start_plan_workflow(goal="Review the migration plan", goal_completion_action="clear")
codex_get_workflow_status(workflowId, refresh_live_goal=true)
  -> threadGoal.syncState + threadGoal.currentGoal
```

MCP пишет цель thread только когда клиент передал `goal`. Для управляемых целей
после completion по умолчанию используется `clear`. Если цель должна остаться
видимой после завершения workflow, можно выбрать `set_complete` или `leave`.
Обычный workflow polling пассивный; используй `refresh_live_goal=true` только
когда MCP должен вызвать live goal methods в app-server.

Запустить Codex code review:

```text
codex_start_review_workflow(thread_id=..., target_type="base_branch", base_branch="main")
  -> workflowId
codex_get_workflow_status(workflowId)
  -> wait_review / read_review_report
```

Или дать MCP создать служебный thread для локального checkout:

```text
codex_start_review_workflow(cwd=..., target_type="uncommitted_changes")
  -> workflowId
codex_get_workflow_status(workflowId)
  -> reviewThreadId + reviewTurnId + finalReport
```

Review workflow сам по себе не меняет файлы. Он выполняется внутри выбранного
Codex sandbox и approval policy. Передавайте `client_request_id`, если клиент
может повторить start request после transport timeout.

Approvals и вопросы:

```text
codex_list_pending_interactions
codex_answer_pending_interaction
```

Секретный ответ может получить только процесс, в котором открыт сам запрос.
В режиме `client` и через `gpt-repo delegate reply` нельзя отвечать на вопросы
с пометкой о секретности: ответ отклоняется до сохранения в очереди.
Не передавайте секреты в обычных ответах.

Диагностика начинается с:

```text
codex_get_runtime_capabilities
codex_health_summary
codex_collect_diagnostics
codex_analyze_issue
codex_repair_issue
```

Repair actions по умолчанию идут с `dry_run=true`.

Status и diagnostic tools также возвращают `agentGuidance` и
`agentGuidanceText`, если MCP видит blocker, failed state, stale run, pending
interaction, duplicate prompt, проблему auth, rate limit или опасный recovery
loop. Агент должен сначала выполнить `agentGuidance.instructions`, а уже потом
решать, retry это или остановка. Если `agentGuidance.loopGuard.allowed=false`,
автоматический recovery нужно остановить, собрать diagnostics и попросить
человека. После timeout нельзя придумывать новый `client_request_id`, если
guidance явно не говорит стартовать replacement workflow.

Для сломанного Plan Mode workflow с разрешениями, заданными через MCP, используйте
`retry_workflow_with_runtime_policy`. Action создает новый workflow с выбранными
sandbox и approval policy, связывает его со старым через `workflowRetryState` и
не пытается оживить старый terminal turn.

`codex_health_summary` по умолчанию отвечает на вопрос, можно ли сейчас ставить
новые задачи. Старые stale или orphaned записи уходят в `historicalDebt` и не
ломают свежую orchestration, если worker, queue и app-server сейчас здоровы. Для
такого долга используйте targeted cleanup, а не блокируйте новую работу.

В status payload есть отдельные freshness-сигналы:

- `operationRowAgeSeconds`: возраст durable operation row;
- `turnFreshness.lastProgressAgeSeconds`: возраст последнего progress event;
- `workerFreshness.heartbeatAgeSeconds`: возраст heartbeat worker-а;
- `stalenessMeaning="operation_row_age"` для старого compatibility-поля
  `stalenessSeconds`.

Публичные status payload являются agent-safe. Operation и workflow status
возвращают `requestSummary` вместо raw `request`: там есть ids, runtime policy,
scheduling intent, input item state, hash output schema, resource keys и hash
текстовых полей. Полного prompt, instructions, raw title, raw image URL/path,
точных token counts, raw command output и приватных путей там нет. Исходный
текст задачи MCP-клиент должен хранить в своем state, а для сопоставления
использовать `requestSummary.*.sha256`.

`codex_get_queue_status` рекомендует `wait_for_worker_slot` только когда есть
реальная queued работа, заблокированная слотами. Если turns выполняются, но
`queueSummary.queued == 0`, queue action будет `none`.

## Нативный Pi RPC (по желанию)

Чтобы запускать задачи через локальный процесс Pi, укажите в
`CODEX_MCP_PI_BINARY` абсолютный путь к доверенному исполняемому файлу с
поддержкой протокола RPC Pi 1.8.0. Используйте один постоянный worker или
один сервер в режиме `inline`. В режиме центрального worker настройте
переменную и у MCP-клиента, и у worker. Без неё Pi отключён. Если `runner`
не задан, используется Codex.

1. Вызовите `codex_submit_task` с `runner="pi_rpc"`, `operation_type="start_chat"`,
   разрешённым `project_id` из реестра проектов и текстом задачи в `message`.
2. Проверяйте выполнение через `codex_get_operation_status(operation_id=...)`.
   Подтверждение приёма не означает, что ответ готов. Встроенная команда Pi
   может завершиться со статусом `handled` без ответа модели. Для отмены
   используйте `codex_interrupt_turn(operation_id=...)`.
3. Для продолжения передайте полученный `chatId` как `chat_id`, укажите
   `runner="pi_rpc"` и `operation_type="send_message"`. Pi использует запущенный
   процесс или открывает сохранённую сессию. Если возобновить её нельзя,
   операция завершится ошибкой, а новый чат не будет создан.

Для выбора доступной модели передайте `provider` и `model_id` вместе. Для обеих
операций можно независимо указать поддерживаемый моделью `thinking_level`:
`off`, `minimal`, `low`, `medium`, `high`, `xhigh` или `max`. Параметры Codex
`model` и `reasoning_effort` для Pi не применяются.

Worker сначала выбирает модель, затем уровень рассуждения и только после
подтверждения настроек отправляет запрос. Без переопределений действуют
настройки Pi или сохранённой сессии. Если уровень не указан, при смене модели
он может измениться. Если Pi отклоняет выбранное значение или подтверждает
другое, запрос не отправляется. Повторной попытки и подмены модели не будет.
Уже применённые настройки не откатываются: например, после неудачной смены
уровня в сессии может остаться новая модель. Поле `runnerState.prePromptSelection`
в статусе содержит полученные от Pi значения `provider`, `modelId` и
`thinkingLevel`, но не доказывает, что модель выполнила задачу.

Pi работает в каноническом каталоге зарегистрированного проекта. Worker перед
отправкой проверяет регистрацию и возобновляет сессию только при совпадении
рабочего каталога. Если старая сессия несовместима, начните новый чат Pi.
Каталог сессий `pi-rpc/` рядом с базой данных должен оставаться закрытым.

Pi использует окружение worker и собственные настройки доверия, инструментов,
расширений, контекста, подтверждений и повторных попыток. Сервер не копирует
учётные данные и не меняет нативную конфигурацию. Профили разрешений Codex
не применяются: параметры разрешений, модели и процессов Codex для Pi
отклоняются. Привязка к проекту и блокировки планировщика не заменяют
песочницу. Настройте окружение и разрешения Pi под задачу. Если интерактивный
запрос нельзя передать клиенту, операция завершается ошибкой: сервер не
отвечает за пользователя. При неинтерактивном запуске Pi может пропустить
конфигурацию недоверенного проекта. Неудачные ходы и ходы с неопределённым
результатом не повторяются автоматически. Для запуска через Bridge отдельно
выберите `pi_rpc` и настройте разрешённые репозитории.

## Runtime capabilities

Вызывайте `codex_get_runtime_capabilities` перед orchestration или после
reconnect. Tool при необходимости стартует MCP-owned app-server, делает короткие
best-effort inventory вызовы и кеширует snapshot на пять минут.

В `client` mode клиентский процесс не стартует свой app-server ради live
inventory. Он возвращает passive worker-managed snapshot, если он есть. При
`refresh=true` MCP ставит worker command и возвращает `refreshCommandId`; дальше
нужно вызывать `codex_get_worker_command_status`.

Ответ содержит:

- количество моделей, default model, hidden flags, input modalities, reasoning efforts и число service tiers;
- permission profiles с `id` и `description`;
- готовность Windows sandbox;
- provider capabilities для web search, image generation и namespace tools;
- счетчики hooks и skills без raw hook commands и абсолютных путей к skills;
- redacted account status, грубые usage bands и рабочее состояние rate limits;
- поддерживаемые app-server schema methods с компактным source, version и hash.

Account inventory безопасен для orchestration. Он показывает, авторизован ли
Codex, тип account и plan, есть ли email, доступен ли usage snapshot и видны ли
проблемы с rate limits или credits. Он не возвращает raw email, account ids,
credit balances, spend limits, exact spend used, daily usage buckets и точные
token counts.

Если один inventory method падает или уходит в timeout, tool все равно
возвращает `ok=true`, `runtimeCapabilities.status="partial"` и машинно-читаемый
warning в `methodResults`. Передайте `refresh=true`, чтобы обойти cache.
`codex_health_summary` показывает небольшой блок `runtimeCapabilities` из
последнего snapshot и сам app-server не стартует. Передайте
`include_account=false`, если клиенту не нужен account, usage или rate-limit
status.

## Progress journal

`codex_get_turn_status` и `codex_get_operation_status` по умолчанию возвращают
компактный блок `progressEvents`. В него попадает видимый для app-server ход
работы: assistant text deltas, plan deltas, reasoning summary text, token usage,
model reroutes и warnings.

Журнал помогает с orchestration и troubleshooting. Он не извлекает скрытую
chain-of-thought. Также он по умолчанию не сохраняет raw tool payloads, command
output и полные unified diffs. Diff-события сворачиваются в безопасные счетчики:
количество измененных строк, размер diff и похожую статистику.

Если клиенту нужен старый status только с сообщениями, передайте
`progress_events=0`. Для ограничения возвращаемого текста используйте
`progress_max_chars`.

В публичном status token usage возвращается грубыми bands, без точных token
counts. Raw audit surfaces могут хранить redacted event payloads для отладки, но
для orchestration нужно использовать `tokenUsage.totalTokensBand` и соседние
band-поля.

## Tool surface

Stable orchestration tools:

- `codex_submit_task`
- `codex_get_operation_status`
- `codex_start_plan_workflow`
- `codex_start_review_workflow`
- `codex_get_workflow_status`
- `codex_approve_plan`
- `codex_list_pending_interactions`
- `codex_answer_pending_interaction`
- `codex_interrupt_turn`
- `codex_archive_thread`
- `codex_unarchive_thread`
- `codex_start_thread_compaction`
- `codex_get_thread_compaction_status`
- `codex_get_runtime_capabilities`
- `codex_health_summary`
- `codex_collect_diagnostics`
- `codex_repair_issue`

Compatibility и read tools:

- `codex_start_chat`
- `codex_send_message`
- `codex_execute_plan`
- `codex_list_projects`
- `codex_list_project_chats`
- `codex_list_active_chats`
- `codex_search_chats`
- `codex_get_chat_status`
- `codex_get_chat`
- `codex_get_turn_status`
- `codex_restart_app_server`
- `codex_get_app_server_status`
- `codex_get_diagnostic_logs`
- `codex_analyze_issue`

Новым клиентам лучше использовать durable operations и workflows.
Низкоуровневые write tools остаются для compatibility.

Read и diagnostic вызовы ограничены так, чтобы их можно было безопасно вызывать
из agent loop. `codex_list_projects` по умолчанию отдает compact cached output,
`codex_search_chats` может вернуть `index_status.time_budget_exhausted=true` вместо долгого
полного refresh, а чтение чатов сначала использует tracked turn и hook history, и
только потом legacy KB fallback. Diagnostics теперь scoped-first:
`scopedFindings` определяют следующий шаг, а `backgroundFindings` остаются
историческим контекстом.

Схемы, формат ошибок, stable tool groups и правила версионирования описаны в
[docs/API_CONTRACT.md](docs/API_CONTRACT.md).

## Result contract

Каждый tool объявляет `outputSchema` и возвращает MCP `structuredContent`.

Успех:

```json
{"ok": true}
```

Domain или tool error:

```json
{
  "ok": false,
  "error": {
    "code": "CODEX_ERROR_CODE",
    "message": "Human readable message",
    "details": {},
    "retryable": false
  }
}
```

Вызывайте `codex_health_summary` при старте и reconnect. В блоке `version` есть
`serverName`, `serverVersion`, `contractVersion`, `toolSurfaceHash`,
`guideHash`, `guideVersion`, рекомендуемые startup/write tools и списки
stable/compatibility tools.

Агент может понять порядок работы без этого README. `tools/list` возвращает:

- `codexMcpGuide`: компактный машинно-читаемый guide с capabilities, flows,
  global rules и runtime limits;
- `toolGroups`: группы рекомендуемых tools;
- `recommendedStartupTool="codex_health_summary"`;
- `recommendedPrimaryWriteTool="codex_submit_task"`.

У каждого tool есть `annotations.codexMcp`: роль, следующие tools, правило
idempotency, признак passive read и `mayStartTurn`. Если клиентская библиотека
скрывает top-level поля из `tools/list`, вызови
`codex_get_agent_contract(detail="compact")` или
`codex_get_agent_contract(detail="full", include_examples=true)`.

## Конфигурация

Конфигурация берется из environment variables или JSON-файла, указанного в
`CODEX_CONTROL_PLANE_MCP_CONFIG`.

Основные переменные:

- `CODEX_HOME`: домашний каталог Codex. По умолчанию `%USERPROFILE%\.codex`.
- `CODEX_PROJECTS_ROOT`: корень проектов для catalog/read tools.
- `CODEX_ALLOWED_ROOTS`: allowlist путей через `;`.
- `CODEX_PROJECTS_REGISTRY`: опциональный JSON registry проектов.
- `CODEX_MCP_STATE_DB`: локальная MCP state DB.
- `CODEX_CONTROL_PLANE_MCP_LOG`: путь к log file.
- `CODEX_MCP_HOOK_HISTORY_ENABLED`: включает SQLite hook history. По умолчанию `true`.
- `CODEX_MCP_HOOK_HISTORY_MAX_TEXT_CHARS`: лимит записи одного hook-сообщения.
- `CODEX_KB_HISTORY_PROJECTS_ROOT`: опциональный legacy-корень нормализованной KB history.
- `CODEX_BINARY_PATH`: явный путь к Codex binary.
- `CODEX_MCP_PERMISSION_MODE=inherit`: включить наследование разрешений Codex.
- `CODEX_MCP_DEFAULT_SANDBOX`: default sandbox для write-операций. По умолчанию `read-only`.
- `CODEX_MCP_DEFAULT_APPROVAL_POLICY`: default approval policy для write-операций. По умолчанию `on-request`.
- `CODEX_MCP_DEFAULT_MODEL`: default Codex model для app-server.
- `CODEX_MCP_DEFAULT_EFFORT`: default effort level.
- `CODEX_MCP_MAX_IMAGE_INPUT_ITEMS`: максимум image attachments на `codex_submit_task`. По умолчанию `10`.
- `CODEX_MCP_MAX_IMAGE_INPUT_BYTES`: максимум bytes для одного local image input. По умолчанию `20000000`.
- `CODEX_MCP_TURN_STALL_TIMEOUT_SECONDS`: порог неактивности для stalled-turn отчетов. По умолчанию `900`.
- Зависшие ходы только диагностируются. Удалите устаревшую настройку `CODEX_MCP_STALLED_TURN_ACTION=interrupt`: при запуске выводится предупреждение, автоматического прерывания нет.
- `CODEX_MCP_APPROVAL_RESPONSE_TIMEOUT_SECONDS`: timeout pending interactions.
- `CODEX_MCP_INSTRUCTIONS_FILE`: опциональный UTF-8 текстовый файл, который
  возвращается MCP-клиентам как `instructions` в ответе `initialize`. По умолчанию
  `~/.codex-control-plane/instructions.md`; если файла нет или он пустой, поле
  `instructions` не отправляется. Подходит для правил оператора, которым должен
  следовать каждый оркестрирующий агент.
- `DEEPSEEK_ENV_PATH`: опциональный `.env` для DeepSeek summary settings.
- `DEEPSEEK_SUMMARY_ENABLED`: включает или отключает remote summary calls.

По умолчанию разрешениями управляет MCP. Значения write policy не являются
жесткими ограничениями.
MCP-клиент может переопределить `sandbox` или `approval_policy` в конкретном
вызове, когда доверенному workflow нужен другой режим.

Plan Mode отличается от обычного pass-through: `read-only` слишком ограничен
для Plan Mode на Windows, поэтому MCP повышает его до `workspace-write`.
Более permissive значения в конкретном вызове, например `workspace-write`,
передаются как есть.

Скопируйте пример в закрытый каталог и укажите абсолютные пути вместо
заполнителей (в JSON переменная `%USERPROFILE%` не подставляется автоматически):

```powershell
$env:CODEX_CONTROL_PLANE_MCP_CONFIG = Join-Path $HOME ".codex-control-plane\config.json"
$env:CODEX_MCP_DEFAULT_SANDBOX = "read-only"
$env:CODEX_MCP_DEFAULT_APPROVAL_POLICY = "on-request"
node dist/server.js
```

См. [examples/codex-control-plane-mcp.config.json](examples/codex-control-plane-mcp.config.json).

### Наследование разрешений Codex

Задайте `CODEX_MCP_PERMISSION_MODE=inherit` в окружении MCP-сервера. В режиме
центрального worker задайте переменную и для MCP-сервера, и для worker.
Перед сменой режима завершите задачи в очереди: по умолчанию worker не берет
задачи, отправленные в другом режиме.

При создании или возобновлении thread и запуске turn Control Plane не передает
`sandbox`, `sandboxPolicy`, `permissions` или `approvalPolicy`. Codex App
Server определяет разрешения по рабочему каталогу задачи, конфигурации Codex и
истории сессии. Для разных репозиториев можно использовать разные профили:
задавать глобальный профиль или сопоставлять репозитории с профилями в MCP не
требуется. Действующий список разрешенных проектов MCP сохраняется.

В этом режиме не действуют значения sandbox и approval по умолчанию в MCP,
параметры вызова `sandbox` и `approval_policy` и нижняя граница sandbox для
Plan Mode. Произвольный `fork_config` также не передается: он может
переопределить конфигурацию Codex, включая разрешения. Настраивайте разрешения в Codex.

## Модель надежности

Сервер рассчитан на обычные сбои локальной оркестрации:

- MCP client timeout после submit задачи.
- Повторный submit с тем же `client_request_id`.
- Повторный submit без idempotency key, но с тем же активным prompt.
- Рестарт MCP между app-server `thread/start` и `turn/start`.
- Два MCP-процесса используют одну SQLite state DB.
- App-server завершился, пока turn был активен.
- Pending approval привязан к старой app-server generation.
- App-server или transcript временно недоступны, но hook history уже сохранила
  prompt, видимый текст агента, финальный ответ и completion status.

Эти случаи хранятся в durable state операций, workflows, turns, hooks и pending
interactions. Terminal statuses явные. `unknown_after_app_server_exit` не
считается успехом.

## Безопасность

- Live smoke prompts должны содержать `MCP LIVE TEST / DO NOT MODIFY FILES`.
- Repairs по умолчанию идут с `dry_run=true`.
- Forced app-server restart может пометить активные turns как unknown или
  orphaned. Предпочитайте `restart_app_server_idle`.

## Проверки

В подкаталоге `control-plane/` выполните те же локальные проверки, что и CI:

```powershell
corepack pnpm run typecheck
corepack pnpm run lint
corepack pnpm test --maxWorkers=3 --testTimeout=30000
corepack pnpm run build
corepack pnpm run smoke
git diff --check
```

Команда `smoke` запускает `node dist/scripts/mcp_live_smoke.js --scenario protocol`
изолированно и без обращения к реальной модели. Скрипты из `dist/scripts/`
собираются из исходников и **не входят** в приватный архив.

### Необязательные проверки с реальными моделями

Используйте только разрешённые одноразовые тестовые проекты. Следующие
команды отправляют реальные задачи. Полная проверка может утвердить и
выполнить план и перезапустить незанятый app-server. Полный сценарий
внешнего клиента может менять файлы проектов. Замените в примере путь и
идентификатор данными одного и того же тестового проекта. Укажите идентификатор
из `codex_list_projects`, не полагайтесь на автоматический выбор.

```powershell
node dist/scripts/mcp_live_smoke.js --scenario safe-operation --cwd "C:\path\to\test-project" --project-id "test-project"
node dist/scripts/mcp_live_smoke.js --scenario full --safe-restart --cwd "C:\path\to\test-project" --project-id "test-project"
```

[Внешний MCP-клиент](docs/EXTERNAL_MCP_CLIENT.md) запускает отдельный
локальный демон. Перед перезапуском его MCP-процесса пересоберите код
TypeScript. Перезапускать Codex Desktop не нужно. Не публикуйте содержимое
`work/external_mcp_client/` и отчёт `corrective_action_plan.md`. Параметр
`--archive-report` сохраняет предыдущие отчёты.

```powershell
node dist/scripts/external_mcp_client.js daemon-start --allowed-root "C:\path\to\test-projects"
node dist/scripts/external_mcp_client.js daemon-restart-mcp --reason after_code_change
node dist/scripts/external_mcp_client.js run-live-test --scenario full --archive-report
node dist/scripts/external_mcp_client.js daemon-stop
```

Порядок проверки пакета и выпуска описан в [чек-листе](docs/RELEASE_CHECKLIST.md)
и [руководстве по публикации](docs/PUBLICATION_GUIDE.md).

## Contributing

Перед issues с diagnostics прочитайте [CONTRIBUTING.md](CONTRIBUTING.md) и
[SECURITY.md](SECURITY.md).

Хорошие GitHub topics для repo:

`typescript`, `nodejs`, `mcp`, `mcp-server`, `model-context-protocol`, `openai-codex`,
`codex`, `codex-desktop`, `agent-tools`, `ai-agents`, `developer-tools`,
`automation`, `orchestration`, `agentic-workflows`, `long-running-tasks`,
`hermes`, `hermes-agent`.
