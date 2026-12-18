# Pratsia API Gateway

Шлюз для HTTP API [Pratsia Next.js](https://github.com/yura888840/pratsia-nextjs-mvp/tree/d98de76c6033fca2b27e77c0b7fd60ba7cd01da8). Node.js 24 выполняет TypeScript напрямую, без сборки и внешних зависимостей. Проверка типов отдельным компилятором не включена.

## Топология

```mermaid
flowchart TD
    Browser --> Nginx
    Nginx -->|/api/*| Gateway
    Nginx -->|Страницы и статика| Next.js
    Gateway -->|Разрешённые маршруты| Next.js
    Next.js --> SQLite
    Next.js -->|NESTJS_CHAT_URL| NestJS
```

Сайт и API используют один origin. Браузер по-прежнему вызывает относительные URL. Сессии, роли, владение записями, проверка команд и лимиты предметной области остаются в Next.js. Публичный поиск принадлежит Common по доступу. Проверку `scope=saved` выполняет Next.js. Подключение шлюза само по себе не переводит экраны с localStorage на API.

## Запуск

В отдельном процессе запусти Next.js на порту 3000. Для проверки шлюза без Next.js достаточно тестов с локальным HTTP-сервером.

```sh
cp .env.example .env
npm test
npm run dev
```

```sh
curl -i http://127.0.0.1:8080/healthz
curl -i 'http://127.0.0.1:8080/api/jobs?limit=2'
curl -i http://127.0.0.1:8080/api/chat -H 'Origin: http://localhost:8080' -H 'Content-Type: application/json' -d '{"action":"start"}'
```

`GET /healthz` проверяет только процесс шлюза. Для проверки связи с Next.js используй поиск. Для запуска без watch используй `node --env-file=.env src/main.ts` или `npm start` с переменными в окружении процесса.

## Настройки

| Переменная | По умолчанию | Назначение |
|---|---|---|
| HOST | 127.0.0.1 | Интерфейс для входящих соединений. В образе Docker используется 0.0.0.0 |
| PORT | 8080 | Порт шлюза |
| PRATSIA_ORIGIN | http://localhost:8080 | Публичный origin страницы, совпадает с настройкой Next.js |
| NEXTJS_ORIGIN | http://127.0.0.1:3000 | Внутренний адрес Next.js без пути. Не указывай публичный прокси, иначе запрос вернётся в шлюз |
| UPSTREAM_TIMEOUT_MS | 20000 | Время на ответ Next.js после чтения запроса, включая тело ответа |
| MAX_BODY_BYTES | 4194304 | Максимум на один запрос. Тело буферизуется до отправки, включая chunked |

Для **каждого POST**, включая чат, шлюз требует точный заголовок Origin. Для CLI и серверных клиентов указывай его явно. Значение не подменяется. Входящие заголовки ролей и X-Forwarded-* не принимаются на доверии. Шлюз сам выставляет Host и протокол из PRATSIA_ORIGIN. Разрешены обычные несжатые тела запросов. Cookie, несколько Set-Cookie, Location и Retry-After передаются без автоматического следования редиректам. Запросы не повторяются.

## Маршруты

Источник списка — [src/routes.ts](src/routes.ts). Поддерживаются только точные пути без завершающего слеша.

| Группа | Метод | Путь |
|---|---|---|
| Common | POST | `/api/auth`, `/api/auth/recovery`, `/api/auth/google`, `/api/chat` |
| Common | GET | `/api/auth/google/callback`, `/api/jobs` |
| Совместимость | GET, POST | `/api/platform` |
| Candidate | GET, POST | `/api/applicant` |
| Employer | GET, POST | `/api/employer`, `/api/company` |
| Admin | GET, POST | `/api/moderation` |
| Admin | POST | `/api/articles` |

Шлюз возвращает 404 для неизвестного пути, 405 для метода, 403 для неверного Origin, 413 при превышении лимита, 415 для сжатого тела, 502 при недоступности Next.js и 504 при тайм-ауте до получения заголовков. Если поток ответа уже начался, ошибка соединения обрывает поток. Логи содержат идентификатор запроса, метод, путь без query, HTTP-статус и время. Для сопоставления используй X-Request-Id.

## Подключение через Nginx

В существующем HTTPS server для pratsia.com.ua направь только API через шлюз. Оставь обработку страниц, статики и Server Components в Next.js. Проверь существующие location и конфигурацию через `nginx -t`.

```nginx
location ^~ /api/ {
    client_max_body_size 4m;
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_read_timeout 30s;
    proxy_next_upstream off;
}
```

Для сайта укажи `PRATSIA_ORIGIN=https://pratsia.com.ua` в обоих процессах. `NESTJS_CHAT_URL` остаётся в Next.js. Ограничь прямой доступ к внутренним портам. До переключения проверь вход, Google callback, выдачу вакансий, отказ чужой роли и чат на тестовом окружении.

## Docker

Пример для общей сети с контейнером Next.js под именем nextjs. В контейнере 127.0.0.1 указывает на сам шлюз.

```sh
docker build -t pratsia-gateway .
docker run --rm --network pratsia -p 127.0.0.1:8080:8080 \
  -e NEXTJS_ORIGIN=http://nextjs:3000 \
  -e PRATSIA_ORIGIN=https://pratsia.com.ua pratsia-gateway
```

## Next.js как клиент шлюза

Для подбора кандидатов запрос инициирует сервер Next.js. Публичный POST /api/employer с action=matchCandidates обрабатывается в Next.js. После проверки владельца Next.js вызывает отдельный внутренний путь, который всегда направлен в Go. Проксирование публичных /api/* через Nginx для этого сценария необязательно.

```mermaid
sequenceDiagram
    participant N as Next.js
    participant G as Gateway
    participant M as Go Matching
    N->>G: POST /internal/matching/v1/matches
    G->>M: POST /api/v1/matches
    M-->>G: CVID и Score
    G-->>N: JSON результата
```

- На Next.js установи API_GATEWAY_ORIGIN на внутренний адрес шлюза и задай MATCHING_VACANCY_MAP для соответствия UUID и числового ID.
- В обоих процессах задай общий API_GATEWAY_TOKEN от 32 символов, например через `openssl rand -hex 32`. Внутренний запрос требует Authorization Bearer с этим токеном. Не публикуй /internal/ через Nginx.
- Только на шлюзе задай GO_MATCHING_ORIGIN (например http://127.0.0.1:8081) и GO_MATCHING_API_KEY. Используй отдельный ключ API_KEY из Go. Разреши IP шлюза на стороне Go и задай Go PORT=8081 для исключения конфликта портов. Между хостами используй TLS.
- Без трёх параметров шлюза функция отключена. Неполная конфигурация останавливает запуск. Внутреннее тело — `{"vacancy_id":42,"top":20}`. В Go передаются только эти два поля и служебные заголовки с X-API-Key. Cookies и токен Next.js не пересылаются. Тайм-аут ограничен меньшим из UPSTREAM_TIMEOUT_MS и 15 секунд.
