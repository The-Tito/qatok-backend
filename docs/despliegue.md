# Despliegue de evaluación

Cómo montar el despliegue de QATO'K decidido en [DEC-30](decisiones-modelado.md#dec-30--despliegue-de-evaluación-mongodb-en-atlas-postgresql-y-neo4j-junto-a-la-api): la interfaz, la API, PostgreSQL y Neo4j en un servidor con Docker Compose, y MongoDB en Atlas. Para desarrollar en tu máquina usa el [inicio rápido](../README.md#inicio-rápido).

Los archivos de esta página no se ejecutan desde el repositorio: se copian a la carpeta del servidor. Se reconstruyeron a partir de la configuración usada en la primera publicación y de los cambios de la migración a Atlas; compáralos con los del servidor antes de reemplazar uno que ya esté funcionando.

El 2026-12-03 se probaron en Docker local las secciones 3, 5, 6, 7 y 9 (construcción, carga, arranque, reconciliación, respaldo y restauración), con las etiquetas indicadas y un MongoDB en contenedor en lugar de Atlas. En esa prueba no se ejercitaron la conexión con Atlas, la emisión de certificados ni el DNS; del `Caddyfile` solo se validó la sintaxis.

## 1. Arquitectura

```
Navegador ── HTTPS ──> Caddy (80/443) ──> web (Next.js, 3000)
                              └─────────> api (Express, 4000) ──> PostgreSQL 16  (contenedor)
                                                           ├────> Neo4j 5        (contenedor)
                                                           └────> MongoDB Atlas  (TLS)
```

| Componente | Dónde corre | Versión |
|---|---|---|
| Interfaz | Contenedor `web` | `qatok-frontend` v2.1.0 |
| API | Contenedor `api` | `qatok-backend` v2.2.0 |
| PostgreSQL (fuente de verdad) | Contenedor `postgres` | `postgres:16-alpine` |
| Neo4j (proyección) | Contenedor `neo4j` | `neo4j:5-community` |
| MongoDB (contenido y evidencias) | Atlas Free | Administrado |
| HTTPS y proxy | Contenedor `proxy` | `caddy:2-alpine` |

## 2. Requisitos

- Un servidor Linux x86 con Docker y Docker Compose. El de evaluación es un EC2 `t3.small` (2 GB) con 1 GB de swap y créditos de CPU en modo `unlimited`.
- **Construye las imágenes con más memoria que la de operación** (o en otra máquina). En AWS se construyeron en una `m7i-flex.large` y después se redujo la instancia.
- Solo los puertos 80 y 443 abiertos al exterior. Las bases publican puertos únicamente en `127.0.0.1`.
- Dos registros DNS de tipo A hacia el servidor: uno para la interfaz y otro para la API.
- Un clúster de MongoDB Atlas, de preferencia en la misma región que el servidor.

## 3. Carpeta del servidor

```bash
sudo mkdir -p /opt/qatok && sudo chown "$USER" /opt/qatok && cd /opt/qatok
git clone --depth 1 --branch v2.2.0 https://github.com/The-Tito/qatok-backend.git backend
git clone --depth 1 --branch v2.1.0 https://github.com/The-Tito/qatok-frontend.git frontend
```

Junto a esas dos carpetas van `compose.yml`, `Caddyfile`, `Dockerfile.api`, `Dockerfile.web` y `.env`.

### `Dockerfile.api`

```dockerfile
FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY shared/package.json shared/
RUN npm ci --include=dev --no-audit --no-fund
COPY backend/src backend/src
COPY backend/tsconfig.json backend/
COPY shared/src shared/src
COPY database database
COPY tsconfig.base.json ./
RUN chmod -R a+rX /app/backend /app/shared /app/database && chmod a+r /app/package.json /app/package-lock.json /app/tsconfig.base.json
USER node
ENV NODE_ENV=production
CMD ["npm", "run", "start", "-w", "@qatok/backend"]
```

### `Dockerfile.web`

Next.js incorpora `NEXT_PUBLIC_API_URL` al compilar: cambia el dominio **antes** de construir.

```dockerfile
FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund
COPY next.config.mjs postcss.config.mjs tsconfig.json ./
COPY src ./src
COPY public ./public
ENV NEXT_PUBLIC_API_URL=https://api-qatok.asolo.tech/api
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app ./
USER node
CMD ["npm", "run", "start", "--", "--hostname", "0.0.0.0"]
```

### `Caddyfile`

Caddy obtiene y renueva los certificados. Sustituye los dos dominios por los tuyos.

```caddyfile
api-qatok.asolo.tech {
    encode zstd gzip
    reverse_proxy api:4000
}

qatok.asolo.tech {
    encode zstd gzip
    reverse_proxy web:3000
}
```

### `compose.yml`

El servicio `mongo` tiene el perfil `carga`: no arranca en operación y solo sirve para preparar los datos de una instalación nueva (§6).

```yaml
name: qatok
services:
  postgres:
    image: postgres:16-alpine
    env_file: .env
    ports:
      - '127.0.0.1:15433:5432'
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U "$${POSTGRES_USER}" -d "$${POSTGRES_DB}"']
      interval: 3s
      timeout: 5s
      retries: 30
    restart: unless-stopped
  mongo:
    profiles: [carga]
    image: mongo:7
    environment:
      MONGO_INITDB_ROOT_USERNAME: ${MONGO_USER}
      MONGO_INITDB_ROOT_PASSWORD: ${MONGO_PASSWORD}
      MONGO_INITDB_DATABASE: ${MONGO_DB}
    ports:
      - '127.0.0.1:27018:27017'
    volumes:
      - mongo_data:/data/db
    healthcheck:
      test: ['CMD', 'mongosh', '--quiet', '--eval', "if(!db.adminCommand('ping').ok) quit(1)"]
      interval: 3s
      timeout: 5s
      retries: 30
  neo4j:
    image: neo4j:5-community
    environment:
      NEO4J_AUTH: neo4j/${NEO4J_PASSWORD}
      NEO4J_server_memory_heap_initial__size: 256m
      NEO4J_server_memory_heap_max__size: 256m
      NEO4J_server_memory_pagecache_size: 64m
    ports:
      - '127.0.0.1:17688:7687'
    volumes:
      - neo4j_data:/data
    healthcheck:
      test: ['CMD-SHELL', 'cypher-shell -u "$${NEO4J_AUTH%%/*}" -p "$${NEO4J_AUTH#*/}" "RETURN 1" >/dev/null']
      interval: 4s
      timeout: 5s
      retries: 60
      start_period: 15s
    restart: unless-stopped
  api:
    image: qatok-api:2.2.0
    build:
      context: ./backend
      dockerfile: ../Dockerfile.api
    env_file: .env
    environment:
      POSTGRES_HOST: postgres
      POSTGRES_PORT: 5432
      NEO4J_HOST: neo4j
      NEO4J_BOLT_PORT: 7687
    healthcheck:
      test: ['CMD', 'node', '-e', 'fetch("http://127.0.0.1:4000/api/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))']
      interval: 4s
      timeout: 5s
      retries: 20
    restart: unless-stopped
  web:
    image: qatok-web:2.1.0
    build:
      context: ./frontend
      dockerfile: ../Dockerfile.web
    environment:
      NODE_ENV: production
    restart: unless-stopped
  proxy:
    image: caddy:2-alpine
    ports:
      - '80:80'
      - '443:443'
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    restart: unless-stopped
volumes:
  postgres_data:
  mongo_data:
  neo4j_data:
  caddy_data:
  caddy_config:
```

## 4. MongoDB Atlas

1. Crea el clúster (el de evaluación es Free, en AWS `us-east-1`).
2. Crea un usuario con el rol `readWrite` **solo** sobre la base `qatok`.
3. En la lista de acceso agrega únicamente la IP pública fija del servidor.
4. Copia la dirección `mongodb+srv://…` **sin usuario ni contraseña**: va en `MONGO_URI`.

El plan Free limita las operaciones por segundo y no incluye respaldos administrados (§9).

## 5. Variables de entorno

El archivo `.env` vive solo en el servidor, con permisos `600`. Este bloque genera los secretos; después completa los dominios y los datos de Atlas.

```bash
cd /opt/qatok
umask 077
cat > .env <<CONFIG
NODE_ENV=production
API_PORT=4000
CORS_ORIGEN=https://qatok.asolo.tech
DB_TIMEOUT_MS=5000
JWT_SECRET=$(openssl rand -hex 32)
POSTGRES_DB=qatok
POSTGRES_USER=qatok
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MONGO_DB=qatok
MONGO_USER=qatok_api
MONGO_PASSWORD=$(openssl rand -hex 24)
MONGO_URI=mongodb+srv://<cluster>.mongodb.net/?retryWrites=true&w=majority
NEO4J_USER=neo4j
NEO4J_PASSWORD=$(openssl rand -hex 24)
CONFIG
```

Usa en Atlas la misma contraseña que quedó en `MONGO_PASSWORD`. Los nombres de las variables y su validación están en [`.env.example`](../.env.example) y en `backend/src/config/entorno.ts`.

## 6. Primera carga de datos

> **Solo para una instalación nueva.** Estos comandos reemplazan el contenido de las tres bases.

Los cargadores solo aceptan bases locales y rechazan `NODE_ENV=production`. Por eso los datos se preparan en el servidor, con un MongoDB temporal, y después se pasan a Atlas. Las cuentas de demostración reciben **contraseñas aleatorias**, no la del dataset local.

```bash
cd /opt/qatok
umask 077
printf 'STUDENT_PASSWORD=%s\nADMIN_PASSWORD=%s\n' "$(openssl rand -hex 18)" "$(openssl rand -hex 24)" > demo.env

docker compose build api web
docker compose --profile carga up -d --wait postgres mongo neo4j
```

```bash
docker run --rm -i --network host --env-file .env --env-file demo.env \
  -e NODE_ENV=development \
  -e POSTGRES_HOST=127.0.0.1 -e POSTGRES_PORT=15433 \
  -e MONGO_HOST=127.0.0.1 -e MONGO_PORT=27018 \
  -e NEO4J_HOST=127.0.0.1 -e NEO4J_BOLT_PORT=17688 \
  qatok-api:2.2.0 bash -se <<'CARGA'
set -euo pipefail
export QATOK_SEED_PASSWORD_HASH=$(node -p 'require("bcrypt").hashSync(process.env.STUDENT_PASSWORD, 10)')
npm run db:relational:reset
node --input-type=commonjs <<'ADMIN'
const pg = require('pg');
const bcrypt = require('bcrypt');
const env = process.env;
(async () => {
  const client = new pg.Client({ host: env.POSTGRES_HOST, port: Number(env.POSTGRES_PORT),
    database: env.POSTGRES_DB, user: env.POSTGRES_USER, password: env.POSTGRES_PASSWORD });
  await client.connect();
  try {
    const hash = await bcrypt.hash(env.ADMIN_PASSWORD, 10);
    await client.query("UPDATE usuario SET contrasena_hash = $1 WHERE rol = 'ADMIN'", [hash]);
  } finally {
    await client.end();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
ADMIN
npm run db:document:reset
npm run db:graph:reset
CARGA
```

Pasa el contenido documental a Atlas. La función `leer` toma un valor de `.env` sin ejecutar el archivo:

```bash
leer() { grep "^$1=" .env | cut -d= -f2-; }
MONGO_USER=$(leer MONGO_USER); MONGO_PASSWORD=$(leer MONGO_PASSWORD); MONGO_DB=$(leer MONGO_DB)

docker compose --profile carga exec -T mongo mongodump \
  --username "$MONGO_USER" --password "$MONGO_PASSWORD" --authenticationDatabase admin \
  --db "$MONGO_DB" --archive --gzip > mongo-carga.archive.gz

docker run --rm -i mongo:7 mongorestore \
  --uri "mongodb+srv://<cluster>.mongodb.net/" \
  --username "$MONGO_USER" --password "$MONGO_PASSWORD" --authenticationDatabase admin \
  --archive --gzip < mongo-carga.archive.gz

docker compose --profile carga rm -sf mongo
```

Comprueba en Atlas que las colecciones conservan su validador, sus índices y el mismo número de documentos.

## 7. Arranque y verificación

```bash
docker compose up -d --wait postgres neo4j api
docker compose up -d web proxy
docker compose ps
```

| Comprobación | Resultado esperado |
|---|---|
| `curl https://<dominio-api>/api/health` | `200`, `"estado": "OK"` y las tres bases con `"ok": true` |
| Iniciar sesión en la interfaz con cada rol (contraseñas en `demo.env`) | Catálogo para el estudiante y administración para la administradora |
| `docker compose exec api npm run reconciliar -w @qatok/backend` | Informe sin diferencias (solo lectura) |

No uses `--apply` contra Atlas: la reparación solo admite bases locales.

## 8. Actualizar y volver atrás

1. Respalda `compose.yml`, `.env` y los datos (§9).
2. En `backend/` o `frontend/`, trae la nueva etiqueta y cámbiala en `compose.yml`.
3. Construye la imagen nueva sin detener la anterior, con memoria suficiente (§2).
4. `docker compose up -d --wait api` (o `web`) y repite la verificación de la §7.
5. Para volver atrás, restaura la etiqueta anterior en `compose.yml` y levanta de nuevo.

Si una versión cambia el esquema de PostgreSQL, ejecuta antes su [migración](../database/README.md#cola-de-sincronización).

## 9. Respaldos

El servidor de evaluación hace un volcado diario con un temporizador de systemd (09:00 UTC). Un volcado equivalente:

```bash
cd /opt/qatok
umask 077
leer() { grep "^$1=" .env | cut -d= -f2-; }
POSTGRES_USER=$(leer POSTGRES_USER); POSTGRES_DB=$(leer POSTGRES_DB)
MONGO_USER=$(leer MONGO_USER); MONGO_PASSWORD=$(leer MONGO_PASSWORD); MONGO_DB=$(leer MONGO_DB)
destino="respaldos/diarios/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$destino"
docker compose exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc > "$destino/postgres.dump"
docker run --rm mongo:7 mongodump \
  --uri "mongodb+srv://<cluster>.mongodb.net/" \
  --username "$MONGO_USER" --password "$MONGO_PASSWORD" --authenticationDatabase admin \
  --db "$MONGO_DB" --archive --gzip > "$destino/mongo.archive.gz"
```

Para restaurar, detén antes la API y la interfaz (`docker compose stop api web`) y, en la misma terminal con las variables ya leídas, indica la carpeta del volcado en `destino`:

```bash
docker compose exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --clean --if-exists < "$destino/postgres.dump"
docker run --rm -i mongo:7 mongorestore \
  --uri "mongodb+srv://<cluster>.mongodb.net/" \
  --username "$MONGO_USER" --password "$MONGO_PASSWORD" --authenticationDatabase admin \
  --drop --archive --gzip < "$destino/mongo.archive.gz"
docker compose up -d api web
```

Neo4j no necesita respaldo: se reconstruye desde PostgreSQL y MongoDB ([reconciliación](modelos/matriz-propiedad.md#6-reconciliación-y-reconstrucción-dueño-a)). Un respaldo que solo vive en el servidor se pierde con él: cópialo fuera.

## 10. Desmantelar

1. Genera un último respaldo y cópialo fuera del servidor.
2. Elimina el servidor, su disco y la **IP pública reservada** (se cobra aunque no se use).
3. Elimina el clúster y el proyecto de Atlas, y los secretos guardados fuera del servidor.
4. Borra los registros DNS.

## 11. Problemas conocidos

| Síntoma | Causa y solución |
|---|---|
| Neo4j tarda minutos en iniciar en una `t3.small` | Con créditos de CPU `standard` la instancia arranca limitada: usa `unlimited` |
| La API da `503` y la base documental aparece con `ok: false` | La IP del servidor no está en la lista de Atlas, o la contraseña no coincide con la de Atlas |
| La API no arranca y avisa «Configuración inválida» | Falta una variable, o `MONGO_URI` incluye usuario y contraseña |
| La interfaz llama a otro dominio | `NEXT_PUBLIC_API_URL` se fija al compilar: reconstruye `web` |

El despliegue de evaluación tiene un límite conocido: el servidor es un punto único de falla (riesgo aceptado en DEC-30).
