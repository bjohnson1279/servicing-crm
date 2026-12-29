# Local Docker runtime

The default profile runs PostgreSQL, Redis, Express and the three portals.
The all profile adds GraphQL, FastAPI and Laravel against the same database.

## Configuration

Copy .env.example to .env for a new installation and set PostgreSQL and Redis
credentials. JWT_SECRET must contain a random shared HS256 signing secret.
LARAVEL_APP_KEY must be base64: followed by the base64 encoding of 32 random bytes.
Keep .env private. The application does not generate a new key on every startup.

Admin uses host port 3102 because 3100 belongs to another local application.
Customer uses 3101 and technician uses 3002. Backends use 3181 through 3184.
Port variables in .env override host bindings; container ports remain fixed.

Each portal uses same-origin /api URLs and the Vite server proxies them to
VITE_API_PROXY_TARGET (http://express-api:8000 in Compose). Standalone Vite
defaults to http://localhost:3182. This proxy target is a server-side address,
not a URL embedded into browser code. Vite allows the exact Docker service hostname and polls bind-mounted files so
Windows source changes are detected. Legacy backend path differences are still
listed in the parity audit.

Customers sign in to the portal with a one-time emailed link. Apply
`shared/database/066_customer_login_tokens.sql` to an existing database, and set
CUSTOMER_PORTAL_URL and the SMTP_* variables in .env so Express can send the link.
A customer's sign-in address is the email on their user record. Only Express
serves customer sign-in today.

Signed-in customers can book, move and cancel visits online. Apply
`shared/database/067_customer_online_booking.sql` to an existing database before
starting the new Express version. Visit times use the tenant's
`recurring_timezone`, then `callback_timezone`, then UTC, so set one of them
first. Bookings follow these .env settings, all optional:

- BOOKING_MIN_NOTICE_HOURS: hours of notice needed to book, move or cancel a visit (24).
- BOOKING_OPEN_DAYS: weekdays customers can book, 1 = Monday to 7 = Sunday (1,2,3,4,5).
- BOOKING_BLACKOUT_DATES: closed dates, such as 2027-01-01,2027-07-05 (none).

Customers can also move or cancel their upcoming visits. Express's recurring job
generation remembers a moved visit's first date. The other backends' job
generation does not, so keep it on Express if customers can move visits.

Customers get an email when a visit is requested, booked, moved or cancelled, by
them or by staff. Apply `shared/database/068_visit_emails.sql` after 067. Emails
wait in `notification_queue`; the backend that runs background jobs sends them
within a minute through the SMTP_* server.

AUTH_DATABASE_URL and WORKER_DATABASE_URL default to the POSTGRES_* login. Set
them only when sign-in and background workers use their own database roles.

## Startup and verification

On a constrained Docker VM, build backend images individually to avoid parallel
dependency downloads and compiler memory pressure. Dependency caches retain
completed downloads across retries.

Run docker compose up -d --build for the default profile, or
docker compose --profile all up -d --build for all four backends.

PostgreSQL and Redis volumes retain their data. Backend source trees do not
hide compiled image artifacts or installed dependencies. Laravel stores writable
files in the laravel-storage volume. GraphQL HR uploads are kept in the
graphql-private-uploads volume, outside the public upload directory. Python reload is disabled in the image.

Run the read-only runtime check from PowerShell after all services are healthy:

    Get-Content -Raw scripts/docker-runtime-smoke.cjs | docker compose exec -T express-api node

The check selects an existing manager/admin identity from the local database,
creates a short-lived token in memory, and checks health, jobs and feature
settings through all four HTTP runtimes. It also checks GraphQL POST handling
and portal proxies, plus unsigned-request denial. It never prints tokens or
customer records and does not mutate domain records. Ordinary usage-metering
middleware may record read requests.

## Background workers

When all backends share one database, only one implementation should run
background workers. Express is enabled by default; GraphQL and Python are
disabled. Override EXPRESS_BACKGROUND_JOBS, GRAPHQL_BACKGROUND_JOBS,
FASTAPI_BACKGROUND_JOBS and LARAVEL_BACKGROUND_JOBS in .env when selecting a
different worker owner. Laravel's HTTP container does not run its schedule; the
`laravel-scheduler` service runs `php artisan schedule:work`, and its schedule
is empty unless LARAVEL_BACKGROUND_JOBS=true.

These switches prevent concurrent processors in the comparison stack; they do
not implement distributed locking or change the deferred recurring-generation
feature. Database migrations remain explicit, not automatic startup operations.

## Database migrations

Do not rerun the whole SQL folder against an existing database: several migrations
are non-idempotent. Inspect installed tables/functions, take a pg_dump backup and
apply only missing migrations in order with ON_ERROR_STOP enabled. Never delete
the PostgreSQL volume to resolve an application startup failure.

## Verification status on October 14

The Express image built and the default stack passed HTTP/proxy, PostgreSQL and
Redis checks earlier in the run. Docker later returned engine HTTP 500/EOF errors
and the WSL control connection timed out. A subsequent host API health check
returned no HTTP response. Docker Desktop was not restarted because the user
requested that other projects remain running.

GraphQL dependencies and Linux Prisma generation completed on a cached retry,
but its final image did not complete. Python and Laravel images did not complete.
Their Docker deployment remains unverified. The runtime smoke script is ready
for use after the engine is available; it has not passed the full all-backend run.

All eight Compose profiles validate independently. The apps profile includes its
Express dependency. Final local GraphQL TypeScript, PHP syntax, Python syntax,
Node smoke-script syntax and whitespace checks passed. Full runtime verification
remains blocked by the engine/WSL condition described above.
