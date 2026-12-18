# Pratsia API Gateway

Самостоятельный HTTP-сервис для Pratsia. Исходная копия находится в [репозитории фронтенда](https://github.com/yura888840/pratsia-nextjs-mvp/tree/9d6fcb3acd09dfd445a5cc68216d7d4982c2dc48/api-gateway). Node.js от 22.16. Зависимости устанавливаются через `npm ci`. Запускается отдельным процессом. В браузере сохраняются относительные пути Next.js.

Для production используй `API_GATEWAY=https://api.pratsia.com.ua` в Next.js. Публичный сайт принимает запросы браузера. Только сервер Next.js обращается к шлюзу по HTTPS с Bearer-токеном. Настрой DNS и TLS на стороне инфраструктуры, сохрани путь и Authorization при передаче от reverse proxy к процессу шлюза. Для локальной проверки можно использовать http://127.0.0.1:8080.

[proxy.json](https://github.com/yura888840/pratsia-nextjs-mvp/blob/9d6fcb3acd09dfd445a5cc68216d7d4982c2dc48/core/http/proxy.json) задаёт шаблоны путей относительно {API_GATEWAY}. Правки JSON требуют пересборки Next.js. Переменные окружения считываются во время работы серверного кода.  [Настройка подключения](https://github.com/yura888840/pratsia-nextjs-mvp/blob/9d6fcb3acd09dfd445a5cc68216d7d4982c2dc48/core/http/gateway-config.js) читает API_GATEWAY и API_GATEWAY_TOKEN один раз при создании клиента. [Клиент](https://github.com/yura888840/pratsia-nextjs-mvp/blob/9d6fcb3acd09dfd445a5cc68216d7d4982c2dc48/core/http/gateway.js) отправляет JSON по имени операции, например `await gateway.post("CHAT_API_ENDPOINT", payload)`. Адреса сервисов, их ключи, лимиты и тайм-ауты задаёт [таблица маршрутов шлюза](src/config.js).

| Вход Next.js | Операция | Вход шлюза | Цель в .env |
|---|---|---|---|
| POST /api/chat | CHAT_API_ENDPOINT | POST /chat | NESTJS_CHAT_URL=http://127.0.0.1:3001/chat |
| POST /api/employer, action=matchCandidates | MATCHING_ENDPOINT | POST /matching | GO_MATCHING_URL=http://127.0.0.1:8081/api/v1/matches |
| POST /ai | AI_ENDPOINT | POST /ai | AI_UPSTREAM_URL=http://127.0.0.1:3001/ai |

Чтобы изменить сервер или путь назначения, поменяй URL в .env и перезапусти только шлюз. Для миграции старых клиентов сохранены алиасы POST /matchCandidates и POST /internal/matching/v1/matches. На основном домене направляй /ai и /api/* в Next.js. Для домена шлюза разреши только служебные запросы от серверов приложения.

## Ограничение запросов через Redis

В каталоге шлюза выполни `npm ci`. Для локальной проверки можно запустить отдельный Redis командой `docker run --rm -d --name pratsia-rate-redis -p 127.0.0.1:6379:6379 redis:7-alpine`. В контейнере шлюза используй DNS-имя Redis в закрытой сети. Укажи в .env шлюза и перезапусти его

```dotenv
REDIS_URL=redis://127.0.0.1:6379
RATE_LIMIT_PREFIX=pratsia
RATE_LIMIT_WINDOW_SECONDS=60
RATE_LIMIT_CHAT=30
RATE_LIMIT_AI=10
RATE_LIMIT_MATCHING=5
```

- Без REDIS_URL лимитер выключен для совместимости со старым окружением. Для production укажи адрес своего Redis, при необходимости используй rediss://. Все экземпляры одного окружения должны иметь одинаковые Redis, префикс, токен и лимиты. Для тестового окружения выбери другой префикс.
- Для каждой пары «клиент и сервис» первое допустимое обращение открывает фиксированное окно. Lua-скрипт атомарно увеличивает счётчик и задаёт срок жизни ключа. Запросы сверх квоты не продлевают окно. У /chat команды start и message расходуют одну квоту. У /matching все алиасы используют один счётчик.
- Проверка выполняется после аутентификации и валидации, перед запросом к сервису. Неудачный вызов сервиса тоже расходует квоту. Неверный токен, отключённый маршрут и /healthz не расходуют квоту. Локальные API Next.js, включая вход и регистрацию, работают как раньше.
- При превышении лимита клиент получает HTTP 429 с Retry-After в секундах и JSON `{"error":"rate_limit_exceeded","retryAfter":12}` (пример). Next.js передаёт этот статус и заголовок браузеру. При недоступности настроенного Redis шлюз возвращает 503 без обращения к сервису. Проверь событие rate_limit_unavailable в журнале. Лимит ожидания Redis — 1 секунда. Для проверки готовности Redis недостаточно одного /healthz.
- После проверки сессии Next.js передаёт в X-Rate-Limit-Subject HMAC от ID аккаунта. Для гостей по умолчанию действует общая квота. Чтобы разделить гостей по IP, настрой Nginx перед **Next.js** на перезапись заголовка `proxy_set_header X-Real-IP $remote_addr;`, закрой прямой доступ к Next.js и только после этого задай `TRUST_PROXY_REAL_IP=1` в Next.js. За балансировщиком убедись, что $remote_addr соответствует клиенту. Клиенты за одним NAT делят квоту. Входящий от браузера X-Rate-Limit-Subject игнорируется. Старые серверные клиенты без идентификатора делят отдельную общую квоту.
- Для интеграционных тестов в каталоге шлюза используй `TEST_REDIS_URL=redis://127.0.0.1:6379 npm test` с тестовым Redis. Без TEST_REDIS_URL две проверки с живым Redis пропускаются.

## Настройка двух сервисов

После первоначальной настройки токена и ключа Go для смены серверов достаточно двух полных URL в `.env` шлюза. Пример для локальных сервисов на разных портах

```dotenv
NESTJS_CHAT_URL=http://127.0.0.1:3001/chat
GO_MATCHING_URL=http://127.0.0.1:8081/api/v1/matches
```

Перезапусти только шлюз. Из его каталога запускай `node --env-file=.env src/main.js`. Если значения задаёт менеджер процессов, обнови их там. Для проверки отправь из доверенного окружения с установленным API_GATEWAY_TOKEN

```sh
curl -i https://api.pratsia.com.ua/chat -H "Authorization: Bearer $API_GATEWAY_TOKEN" -H 'Content-Type: application/json' -d '{"action":"start"}'
curl -i https://api.pratsia.com.ua/matching -H "Authorization: Bearer $API_GATEWAY_TOKEN" -H 'Content-Type: application/json' -d '{"vacancy_id":1,"top":5}'
```

Для второго запроса укажи существующий ID вакансии из Go. Проверка /healthz показывает только состояние процесса.

### Недоступность сервиса

Шлюз возвращает HTTP 503 и `{"error":"service_unavailable"}` для известного маршрута без адреса, для матчинга без ключа Go, при сетевой ошибке, тайм-ауте или ответе сервиса 401, 403, 408, 502, 503, 504. Остальные маршруты продолжают работать. Сам шлюз требует корректный токен при запуске. Неверный токен клиента даёт 401, неизвестный путь или отсутствующая вакансия Go — 404, некорректный JSON ответа — 502.

## Запуск локально

1. Создай общий секрет командой `openssl rand -hex 32`. Используй его в обоих процессах в API_GATEWAY_TOKEN. Храни секрет на сервере.
2. В корневом .env Next.js установи параметры из первого блока. Удали устаревшие NESTJS_CHAT_URL, API_GATEWAY_CHAT_URL и API_GATEWAY_MATCHING_URL из окружения Next.js.
3. Скопируй .env.example в .env и заполни второй блок. Для одного чата оставь GO_MATCHING_URL и GO_MATCHING_API_KEY пустыми.
4. Запусти `npm run dev` в корне этого репозитория. В другом терминале запусти `npm run dev` из корня pratsia-nextjs-mvp. Запусти NestJS на порту 3001. Для каждого изменения окружения перезапускай соответствующий процесс.

### .env фронтенда

```dotenv
API_GATEWAY_TOKEN=<общий секрет>
API_GATEWAY=http://127.0.0.1:8080
MATCHING_VACANCY_MAP={}
```

### .env шлюза

```dotenv
HOST=127.0.0.1
PORT=8080
API_GATEWAY_TOKEN=<общий секрет>
NESTJS_CHAT_URL=http://127.0.0.1:3001/chat
GO_MATCHING_URL=
GO_MATCHING_API_KEY=
AI_UPSTREAM_URL=
```

Для Go задай обе переменные и [сопоставление вакансий](https://github.com/yura888840/pratsia-nextjs-mvp/blob/9d6fcb3acd09dfd445a5cc68216d7d4982c2dc48/docs/matching.md). Если API_GATEWAY пуст и старые URL удалены, чат работает в деморежиме, подбор кандидатов отключён. Если шлюз настроен, отключённый маршрут возвращает 503. Локальной подмены ответа при ошибке нет.

## Пример POST /ai

Укажи AI_UPSTREAM_URL в .env, например http://127.0.0.1:3001/ai. Адрес должен вести к выделенному обработчику, а не обратно к сайту или шлюзу. Перезапусти шлюз.

```sh
curl -i http://localhost:3000/ai -H 'Content-Type: application/json' -d '{"message":"Привіт"}'
```

Эндпоинт доступен гостям. Подключай только сервис, чей JSON, включая сообщения об ошибках, разрешено показывать публично. Передаются JSON до 64 КиБ и статус ответа с учётом правил недоступности выше. Cookies, заголовки авторизации пользователя и query не пересылаются. Нет поддержки SSE и загрузки файлов. Без AI_UPSTREAM_URL маршрут возвращает 503. Ограничение ожидания шлюза составляет 15 секунд.

## Проверка

```sh
npm test
curl -i http://127.0.0.1:8080/healthz
curl -i http://localhost:3000/api/chat -H 'Content-Type: application/json' -d '{"action":"start"}'
```

Проверка /healthz подтверждает запуск процесса. Для проверки назначения отслеживай POST /chat в журнале шлюза и NestJS. На команду start NestJS должен вернуть sessionId формата UUID v4. На message с этим sessionId и строкой message ожидается JSON с непустой строкой reply.

## Развёртывание

Для запуска из корня репозитория с локальным файлом настроек используй `node --env-file=.env src/main.js`. Команда `npm start` ожидает переменные окружения процесса. Для контейнера собери из корня `docker build -t pratsia-gateway .`. В сети контейнеров используй HOST=0.0.0.0 и DNS-имена сервисов в URL. Не открывай порт шлюза в интернет. Для удалённых соединений используй HTTPS. Шлюз разворачивается отдельно от артефакта Next.js.

Запросы к шлюзу используют Bearer-токен. Шлюз не пересылает этот токен или cookies пользователя. Ключ X-API-Key отправляется только в Go. Лимиты ожидания NestJS и Go составляют 13 и 15 секунд соответственно. Для чата и подбора ошибки назначения скрыты. Маршрут /ai возвращает JSON сервиса, кроме ошибок недоступности.
