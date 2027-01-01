# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Construye aplicaciones de negocio tipadas con IA y opera proyectos aislados en infraestructura bajo tu control.**

SupaCloud combina un plano de control y datos multi-proyecto escrito en Rust (`30` crates puros en Rust) con
una capa opcional de ingeniería de aplicaciones en tiempo de compilación (`22` paquetes TypeScript). La
plataforma gestiona el aislamiento por proyecto en PostgreSQL 19 (`pgvector` predeterminado), FerrisKey `v0.10.x` OIDC multi-realm sin forks (`:3333`), Realtime `pgoutput` en Rust (`Shapes` + `yrs` CRDT + lecturas causales `x-supacloud-min-lsn`), coordinación de clúster `PeerMesh` + CAS en PG 19 sin middleware, puente IoT `RMQTT 5.0` -> PGMQ fragmentado, Release Sagas
atómicas, dominios personalizados sin cabeceras en Pingap, observabilidad, actualizaciones y
recuperación. La capa de aplicación une un motor AST Rust Oxc multinúcleo (`crates/app-compiler`) y `contentMapper` de TypeScript 7.1 (`.zmodel`, `.linq`, `.logdef`, `.read.sql`, `.graphql`) para ofrecer generación estática AOT zero-eval (`publishAot: false | true` de dos modos), Fabrics Metalama 2027.0 de 8 niveles, 260
diagnósticos del compilador (`SC1xxx`–`SC8xxx`), verificación de índices compuestos `SC4255` + `EXPLAIN`, informes offline `aspects --html` / SARIF 2.1.0 (`--sarif`), 6 herramientas MCP de solo lectura y validación acotada al alcance modificado.

[Empezar con vibecoding](#inicio-rápido) · [Elegir un límite](#elige-tu-límite) · [Entender la arquitectura](#arquitectura) · [Leer la documentación](#documentación)

El README en inglés es la fuente canónica. Consulta la [política de traducción](docs/translation-policy.md)
para las reglas de sincronización y los límites de evidencia.

![SupaCloud separa la plataforma multi-proyecto en Rust, la ingeniería estática opcional y el runtime Standalone de binario único en límites operativos claros.](docs/assets/readme/overview.es-ES.svg)

<!-- section:goals -->
## Para qué sirve SupaCloud

SupaCloud está diseñado para equipos que buscan velocidad con desarrollo
asistido por IA sin permitir que un agente improvise límites de módulos,
políticas de base de datos o pasos de despliegue en cada cambio, manteniendo el
control de su propia infraestructura.

| Necesidad | SupaCloud ofrece |
| --- | --- |
| Iterar funcionalidades con orden | Un espacio TypeScript + ZModel convencional, generadores y un flujo unificado `supacloud app` por CLI y MCP. |
| Acotar el contexto de la IA | `.supacloud/ai-digest.md` (`< 4 KB`) y `app context` proyectan solo el grafo de módulos, la matriz RLS y los contratos relevantes. |
| Detectar errores en compilación | Codegen AOT estático de dos capas, Fabrics al estilo Metalama, reconciliación `FORCE ROW LEVEL SECURITY` y verificación zero-eval. |
| Operar proyectos aislados | Plano de control y datos en Rust (`platformd`, `opsd`, `data-gateway`, `worker-supervisor`), Pingap, Web Console y flujos PITR. |

La aplicación posee las reglas de dominio, relaciones y autorización sobre
objetos. La plataforma posee el aislamiento por tenant (`supa_<ref>`), FerrisKey `v0.10.x` OIDC multi-realm sin forks (`/realms/{project_ref}` compatible con `/auth/v1/*`, JWKS asimétrico ES256/RS256 y proyecciones `supa_<ref>.auth.users` firmadas con HMAC), los
límites criptográficos, la activación inmutable de artefactos y la operación del
host. La federación externa con SupAuth mediante JWKS sigue disponible opcionalmente para SSO entre aplicaciones.

<!-- section:choose -->
## Elige tu límite

Estas capacidades cubren ámbitos operativos distintos y complementarios; no son ediciones intercambiables:

| Qué necesitas hacer | Empieza aquí | Qué gestiona |
| --- | --- | --- |
| Ejecutar un servidor de un nodo sin Pigsty | [Perfiles de despliegue](docs/deployment-profiles.md) | Perfiles `podman` o `solo`, unidades Quadlet/systemd, PostgreSQL externo explícito y límites de recuperación. |
| Instalar en un host Linux con air-gap | [Entrega offline air-gap](docs/offline-airgap-delivery.md) | Paquetes `.run` y `.tar.xz` firmados con Ed25519 para `amd64`/`arm64`, PostgreSQL incluido o externo, actualización y rollback offline. |
| Operar múltiples proyectos aislados | [Operaciones de plataforma](docs/platform-operations.md) | Pigsty `v4.7.0` / PostgreSQL 19, plano Rust de control y datos, Pingap, Web Console y operación diaria en cuatro planos. |
| Construir una aplicación modular y tipada | [Framework de aplicaciones](docs/application-framework.md) | Pila opcional `@supacloud/app` + `@supacloud/compiler` + `@supacloud/host` + ZModel; el starter local no es un despliegue productivo. |
| Ejecutar un backend local-first o de un proyecto | [SupaCloud Standalone](#supacloud-lite) | Binario único en Rust (`crates/standalone`) + PostgreSQL por Unix Socket privado + worker `SCR1` Bun integrado y `/_studio`. |

Elige Full Platform cuando necesites aislamiento multi-proyecto, FerrisKey OIDC
multi-realm y ciclo de vida independiente de Postrust o gobernanza operativa compartida. Elige
Standalone cuando un único proceso autónomo encaje con desarrollo local,
worktrees de CI o un host pequeño de un solo proyecto.

<!-- section:start -->
## Inicio rápido

### 1. Crea una aplicación para desarrollo asistido por IA

```bash
npm install -g @supacloud/cli
supacloud app init --root ./orders-api --name orders-api
cd orders-api
bun install
bun run check
```

La estructura generada es directa: `src/application.ts`, `src/app.module.ts`,
`src/features/`, `src/shared/`, `generated/` y `.supacloud/ai-digest.md`.
Mantén los módulos de negocio en `src/features/` y no edites `generated/**` a
mano.

### 2. Usa el ciclo local acotado

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` entrega al agente el grafo relevante. `verify --changed` usa Git para
validar tipos, contratos y pruebas de los módulos afectados. `doctor` emite
diagnósticos estables `SCxxxx` con planes de reparación verificados por SHA-256;
`fix` previsualiza por defecto y nunca inventa permisos de negocio.

### 3. Ejecuta la aplicación

```bash
bun run dev
```

Este comando ejecuta el entorno local de desarrollo. Conecta verificación real
de identidad, persistencia PostgreSQL, políticas RLS y pruebas de aceptación
antes de pasar a producción.

### 4. Elige un runtime cuando estés listo

Para desplegar la plataforma autoalojada completa, revisa el [baseline estable](docs/self-hosted-stable-baseline.md)
y sigue el [manual de operaciones](docs/platform-operations.md):

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

Descarga el bootstrap directamente del repositorio oficial. Un proxy explícito
solo actúa como respaldo para descargas posteriores de Release/API, y todo
artefacto requiere verificación SHA256 y de procedencia.

Las instalaciones nuevas usan por defecto el perfil Podman de un nodo salvo que
se seleccione Pigsty (`v4.7.0`, PostgreSQL 19) o una base de datos externa.
Consulta [perfiles de despliegue](docs/deployment-profiles.md) y la
[guía Podman de un nodo](podman/self-host/README.md).

Para servidores Linux con air-gap, descarga el paquete offline completo firmado
con Ed25519 desde [GitHub Releases](https://github.com/vibeunion/supacloud/releases)
(`offline-v<version>` para `linux-amd64` y `linux-arm64`, junto a `.sha256`) y
sigue la [guía de entrega offline air-gap](docs/offline-airgap-delivery.md).

### Construir una aplicación

Usa una versión publicada de `@supacloud/cli` con las versiones alineadas del
framework. Consulta el [manual del framework](docs/application-framework.md)
para elegir plantilla (`minimal`, `client`, `command`, `model-command`, `fullstack`, `enterprise-vibecoding`) y nivel
de gobernanza (`starter`, `standard`, `enterprise`).

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

El `app init` predeterminado (`minimal`) instala `@supacloud/app`,
`@supacloud/compiler`, `@supacloud/host` (host nativo `Bun.serve` sin Elysia) y
Effect, manteniendo `@supabase/supabase-js` como cliente del plano de datos.
Para un directorio solo de cliente usa `supacloud app init --template client`.
El aprovisionamiento del plano de control no compila ni importa código de la
aplicación.

<a id="supacloud-lite"></a>
### Ejecutar SupaCloud Standalone (Binario Único)

Descarga un binario único precompilado (`supacloud-standalone-{linux,macos}-{amd64,arm64}` con `SHA256SUMS`) desde [GitHub Releases](https://github.com/vibeunion/supacloud/releases) (`standalone-v<version>`), o compílalo e inícialo desde el código fuente en el directorio del proyecto:

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

En otra terminal, desde el mismo directorio:

```bash
./dist/supacloud keys --project-dir .
```

Usa la clave anónima con `@supabase/supabase-js` y nunca incluyas la clave
`service_role` en el navegador. El estado vive por defecto en `.supacloud/`:
PostgreSQL nativo escucha por un Unix Domain Socket privado `0700`
(`listen_addresses=''`), Realtime corre en Rust sin FFI, `/_studio` ofrece
consola local y las Edge Functions se ejecutan en el worker integrado `SCR1`
BunJS + `@supacloud/host` sin requerir `bun` en el sistema.

<a id="human-entrypoints"></a>
### Usa la CLI correcta

| Comando | Propietario y propósito |
| --- | --- |
| `supacloud` | Desarrolladores de proyecto: ciclo Vibecoding, migraciones, Edge Functions, storage, colas, logs y despliegues Pages. |
| `supacloud-admin` | Operadores de plataforma: instalación, transacciones de upgrade, ajustes dinámicos, backups, diagnósticos SSH y ciclo de vida de tenants. |
| `supacloudctl` | Dispatcher local opcional para ambas CLI; distinto del binario gestionado `/usr/local/bin/supacloud` del servidor. |

Instala ambas CLI locales con `npm install -g supacloud` (que expone
`supacloudctl`) o instala `@supacloud/cli` y `@supacloud/admin` por separado.
La precedencia de credenciales y los modos MCP se detallan en la
[guía de CLI y MCP](docs/cli-guide.md).

<!-- section:architecture -->
## Arquitectura

### De las declaraciones a la ejecución

![El flujo de la aplicación pasa de declaraciones TypeScript por compilación estática hasta contratos AOT generados y el host nativo Bun.serve sin Elysia (@supacloud/host), manteniendo los servicios de dominio en la aplicación.](docs/assets/readme/build-runtime.es-ES.svg)

Las lecturas ordinarias y el CRUD de bajo riesgo usan `@supabase/supabase-js`
contra Postrust y PostgreSQL RLS. En el carril compilado de aplicación,
`@supacloud/app` declara módulos, controladores, comandos durables, jobs y
aspectos estáticos; `@supacloud/compiler` aplica Fabrics Metalama de 8 niveles con `260` diagnósticos activos
(`SC1xxx`–`SC8xxx`) y emite fábricas monomórficas zero-eval, decodificadores
TypeBox AOT, serializadores JSON de una pasada, row mappers SQL estáticos y clientes tipados;
`@supacloud/host` ejecuta los módulos directamente sobre `Bun.serve`
bajo un contrato `.NET PublishAot` de dos modos (`publishAot: false` predeterminado JSC FTL JIT `js-bundle` frente a `publishAot: true` `native-aot` 100% estático sobre `bundle/index.aot.ts` verificado, con promoción `"auto"` en plataforma y diagnóstico CLI local opcional `publishAot: "compatible"` / `explain-aot`). Ver
[static-aop.md](docs/architecture/static-aop.md),
[tiered-aot-governance.md](docs/architecture/tiered-aot-governance.md) y
[metalama-alignment.md](docs/architecture/metalama-alignment.md).

### De la solicitud al almacenamiento aislado

![Las solicitudes autorizadas resuelven un projectRef confiable antes de enrutar a un binding S3 propio del proyecto, sin fallback automático entre backends.](docs/assets/readme/project-storage.es-ES.svg)

`supacloud-data-gateway` resuelve el almacenamiento solo tras verificar el JWT o
la clave opaca `sb_*` y aplicar el contexto RLS del proyecto. Un proyecto
vinculado dirige todos sus buckets lógicos a un único backend compatible con S3
con endpoint, credenciales, bucket físico y prefijo raíz propios. Cualquier
fallo devuelve error explícito sin recurrir al almacenamiento compartido; ver el
[manual de almacenamiento y medios](docs/image-service-imgproxy-compatibility.md).

<!-- section:benchmarks -->
## Benchmark de sobrecarga del framework

![Benchmark en CI cloud comparando 9 frameworks en POST /echo con contratos de validación equivalentes durante 5 rondas rotadas de 10.000 solicitudes.](docs/assets/readme/framework-benchmark.es-ES.svg)

<!-- benchmark-table:start -->
Baseline medido en CI cloud (2027-01-01, commit `049372b06`, 4 vCPU AMD EPYC 9V45 96-Core Processor en `linux/x64`, 5 rondas rotadas × 10,000 solicitudes/escenario, Go keep-alive loadgen concurrencia 64, warmup 1,000, 0 errores):

| Ruta | Runtime / artefacto | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 87.18 MiB)` | 89,815 (1.73 ms) | 101,363 | 97,529 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 87,744 (1.69 ms) | 99,196 | 96,215 |
| Hono 5 | `Bun 1.5.0 (hono 5.0.5)` | 82,270 (1.93 ms) | 88,340 | 89,666 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 78,717 (1.85 ms) | 95,729 | 96,613 |
| Gin | `Go version binary (gin 1.11.0, 29.81 MiB)` | 74,958 (2.40 ms) | 78,586 | 82,302 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 39,738 (3.07 ms) | 64,505 | 61,156 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 30,813 (2.89 ms) | 47,000 | 47,558 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 17,797 (5.68 ms) | 29,734 | 33,682 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 17,320 (4.94 ms) | 22,088 | 33,364 |
<!-- benchmark-table:end -->

Todas las rutas validan el mismo contrato de entrada y sondas de borde antes de
medir; se excluye el transporte crudo sin validación. Los datos proceden de
[framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json)
y se actualizan mediante PR automático en CI tras publicar paquetes principales.
Consulta [framework-performance-benchmark.md](docs/framework-performance-benchmark.md)
y [benchmarks/framework-comparison/README.md](benchmarks/framework-comparison/README.md)
para reproducir tanto esta prueba como el benchmark cloud **PostgreSQL 18 + ES256 (`db-auth`)**, donde SupaCloud Stage-2 Native AOT alcanza **16,248.1 RPS medianos** (P99 `8.078 ms`) en `GET /auth/me` frente a Elysia 2 (`14,802.8`), Gin (`14,288.0`), NestJS 12 (`9,659.1`) y Fastify 5 (`7,732.0`). Las cifras loopback superiores aíslan únicamente la sobrecarga HTTP.

### Comparativa frente a competidores: por qué elegir SupaCloud

SupaCloud integra verticalmente dos planos que normalmente se ensamblan por separado: **infraestructura BaaS multi-proyecto autoalojada** y un **framework TypeScript gobernado en compilación**:

#### 1. Plataforma autoalojada multi-proyecto frente a competidores BaaS

| Dimensión | SupaCloud (Full Platform y Standalone) | Supabase (Cloud / Docker autoalojado) | Appwrite | PocketBase | Convex / Firebase |
| --- | --- | --- | --- | --- | --- |
| **Aislamiento multi-proyecto** | PG 19 `supa_<ref>` por proyecto, roles dedicados, HBA `samerole`, secretos `enc:v2:` y `data-gateway` Rust sin bloqueos en un mismo host Linux | SaaS en nube o 1 pila Docker Compose por proyecto autoalojado | Esquemas MariaDB compartidos en pila PHP/Swoole multi-contenedor | Un archivo SQLite embebido por binario Go | Nube propietaria cerrada sin plano multi-tenant autoalojado completo |
| **Dependencia de middleware y clúster** | **Cero middleware externo** (solo `Rust + PostgreSQL 19 + Bun`: `PeerMesh` integrado + leases/CAS en PG 19, Realtime `pgoutput` en Rust `Shapes` + `yrs` CRDT + `x-supacloud-min-lsn`, `pgredis` L1 + `LISTEN/NOTIFY` `{hashTag}`, PGMQ fragmentado + `RMQTT 5.0` IoT, `pgvector` por defecto) | Kong, GoTrue, PostgREST, Elixir Realtime, Vector, Supavisor, imgproxy (12+ contenedores) | MariaDB, Redis, workers Swoole, Traefik, ClamAV | Cero middleware externo (SQLite de un solo escritor) | Almacenamiento y motor de consultas propietarios en la nube |
| **Releases atómicos multi-superficie** | `opsd` Release Saga v2 coordina DDL SQL, recarga Postrust, Functions, Pages, Cron y sincronización CAS de ACME/TLS y dominios personalizados sin cabeceras en Pingap con rollback Auto-CAS inverso | Despliegues CLI separados para BD y Functions; Pages requiere hosting externo | Despliegues separados sin saga transaccional BD + código | Actualización manual de binario y migraciones | Push atómico en nube atado a un motor propietario fuera del ecosistema PostgreSQL |
| **Air-gap, binario único y Auth empresarial** | Instaladores offline `.run` firmados con Ed25519 + binario `SCR1` Standalone sin Docker + FerrisKey `v0.10.x` OIDC multi-realm sin forks (`:3333`, Passkey/TOTP/DCR/RFC 8693 y migración GoTrue sin cambio de clave), puente OIDC Abyss (WeChat/Alipay/DingTalk/WeCom/Feishu), Mini-Program y SMS OTP | Cloud exige internet; Docker exige espejado manual e integraciones Auth propias | Dependiente de Docker; sin instalador offline de binario único | Binario único Go, pero limitado a SQLite sin `FORCE RLS` de PG 19 | Bloqueado en nube pública; sin entrega on-premise air-gap |

Consulta [SupaCloud frente a Supabase y alternativas BaaS](docs/supacloud-vs-supabase.md) para revisar la compatibilidad de protocolos y criterios de elección.

#### 2. Pila compilada de aplicación frente a frameworks TypeScript

| Dimensión | SupaCloud (`app` + `compiler` + `host` + `db`) | NestJS 12 | AdonisJS v6 | Elysia 2 | Fastify 5 |
| --- | --- | --- | --- | --- | --- |
| **DI y límites modulares** | Fábricas monomórficas sin contenedor resueltas con `ts.TypeChecker`; bloqueo en compilación de ciclos (`SC1001`), fugas de alcance (`SC1002`), cruces de módulos (`SC1003`), visibilidad `@Internal`/`@Closed` (`SC4257`/`SC4258`) y herencia `includeDerivedTypes` | Contenedor dinámico con `reflect-metadata`; errores de alcance suelen aparecer al arrancar o en ejecución | Contenedor IoC en runtime; sin prueba estática del DAG de alcances | Encadenamiento `.decorate()` / `.derive()`; sin contenedor DI modular | Encapsulación `avvio` y decoradores; sin DI modular estático |
| **AOP, Zero-Eval y Native AOT** | Fabrics Metalama de 8 niveles, `CachingProfile` (`L1+L2` + `{hashTag}`), TypeBox `Code()` estático, serializador `O(K)`, `publishAot: false | true` de dos modos (`js-bundle` / `native-aot`), `aspects --html` y SARIF 2.1.0 offline y 6 herramientas MCP del compilador (**100% zero-eval**) | Guards/Interceptors/Pipes en runtime + RxJS + reflexión `class-validator` dificultan AOT estático | Middleware en runtime + VineJS sobre Node.js; sin pipeline Native AOT de binario único | `TypeCompiler` invoca `new Function` en runtime, fallando bajo políticas estrictas zero-eval / AOT | `ajv` y `fast-json-stringify` usan `new Function` en runtime salvo precompilación externa |
| **Extensiones de lenguaje sin codegen en disco** | `contentMapper` TS 7.1 + Rust Oxc importan directamente `.zmodel`, `.linq` (`groupBy`/`having`/cursores keyset), `.logdef` (`Symbol.dispose` + métricas tipadas `Counter`/`Histogram` `SC6025`), `.read.sql` y `.graphql` | Solo `.ts`; Prisma/GraphQL requieren pasos previos de generación en disco | Solo `.ts` + plantillas HTML Edge | Solo `.ts` (genéricos encadenados profundos penalizan `tsc` en monolitos grandes) | Solo `.ts` / `.js` |
| **Seguridad BD, índices y comandos durables** | ZModel -> PG 19 `FORCE RLS` (`SC4235`), QuickFix de índices B-tree `SC4255` + validación `EXPLAIN` en PGlite, ledger `@Command` CTE en 1 RTT y contratos `Effect` exhaustivos | Delegado a ORMs externos sin prueba en compilación de RLS ni índices B-tree | ORM Lucid ActiveRecord en runtime sin verificación estática de RLS o índices; colas sobre Redis | Sin capa de datos integrada, ledger durable ni puerta `EXPLAIN` en compilación | Micro-kernel HTTP; gobernanza de dominio y BD a cargo del usuario |

Consulta [Comparativa de arquitectura: SupaCloud frente a NestJS, AdonisJS, Elysia, Fastify y .NET / Metalama](docs/framework-comparison.md) para el análisis de 10 dimensiones y la matriz AOP de 16 dimensiones con comparativa sintáctica entre 5 frameworks.

<!-- section:compatibility -->
## Garantías y evidencia

| Límite | Cómo interpretarlo |
| --- | --- |
| Repositorio frente a releases | Fusionar en `main` no implica publicación de paquetes ni despliegue en producción (`合码≠上线`). `docker/self-host` ejecuta una pila Compose de evaluación de un solo tenant y no demuestra aislamiento multi-proyecto en Pigsty ni multi-realm en FerrisKey. Las puertas 2–4 y HA exigen evidencia fechada en un host real; consulta el [baseline estable](docs/self-hosted-stable-baseline.md). |
| Baseline Pigsty y PostgreSQL | Las instalaciones nuevas fijan Pigsty `v4.7.0` con PostgreSQL 19 (`PG_VERSION=19`). Sigue la [guía de actualización de PostgreSQL y Pigsty](docs/postgres-major-upgrade.md). |
| Compatibilidad y retirada | Las retiradas automáticas por versión del compilador (codemods `supacloud-compiler migrate --write` para `SC9001`–`SC9009`), épocas de Edge Runtime e interruptores de tráfico cero siguen la [política de compatibilidad y deprecación](docs/compatibility-and-deprecation-policy.md). |
| Contratos generados | Actualiza juntos `@supacloud/compiler`, `@supacloud/app`, `@supacloud/host`, `@supacloud/db` y `generated/`, verificando ausencia de deriva con `supacloud-compiler check`. |
| Clientes y CLI de Supabase | La compatibilidad cubre los protocolos REST, Auth, Storage, Realtime, Functions y PGMQ documentados y probados, no todos los servicios comerciales de Supabase Cloud. |
| Standalone | OIDC `dev_auth` en proceso de Standalone está orientado a desarrollo local y despliegues de un proyecto; usa Full Platform cuando requieras FerrisKey OIDC multi-realm, federación Abyss y aislamiento multi-proyecto. |
| Garantías de ejecución | Las pruebas en memoria no demuestran atomicidad de PostgreSQL ni proveedores S3 reales. El precalentamiento y los reintentos mitigan fallos transitorios sin prometer latencia cero incondicional. |

<!-- section:docs -->
## Documentación

| Área | Empieza con |
| --- | --- |
| Visión general y comparativas | [Introducción al proyecto](docs/project-introduction.md) · [Baseline estable](docs/self-hosted-stable-baseline.md) · [SupaCloud frente a Supabase y BaaS](docs/supacloud-vs-supabase.md) · [Comparativa de frameworks](docs/framework-comparison.md) |
| Arquitectura y plano Rust | [Arquitectura multi-tenant](docs/architecture-multi-tenant.md) · [Operaciones Rust y Release Saga](docs/rust-ops-cutover.md) · [AOP estático](docs/architecture/static-aop.md) · [AOT de dos modos](docs/architecture/tiered-aot-governance.md) · [Fabrics Metalama](docs/architecture/metalama-alignment.md) |
| Instalación y operación | [Perfiles de despliegue](docs/deployment-profiles.md) · [Entrega offline air-gap](docs/offline-airgap-delivery.md) · [Operaciones de plataforma](docs/platform-operations.md) · [Referencia de entorno](docs/environment-reference.md) · [Actualización a PostgreSQL 19](docs/postgres-major-upgrade.md) |
| Aplicación y base de datos | [Rutas doradas Vibecoding](docs/vibecoding-golden-paths.md) · [Framework de aplicaciones](docs/application-framework.md) · [Gobernanza de base de datos](docs/database-governance.md) · [Comparativa de frameworks](docs/framework-comparison.md) · [Códigos diagnósticos](docs/errors/README.md) |
| Runtime, entrega y SDKs | [Guía CLI y MCP](docs/cli-guide.md) · [Edge Runtime y colas](docs/edge-runtime-guide.md) · [Alojamiento frontend](docs/frontend-hosting.md) · [Aprobaciones durables](docs/approval-durable.md) · [SDK @supacloud/js](docs/supacloud-js.md) |
| Seguridad, caché y medios | [Auth y ReBAC v1.2](docs/authorization-boundary.md) · [Plano privado de caché](docs/pgredis-runtime.md) · [Storage y medios Candle](docs/image-service-imgproxy-compatibility.md) · [Observabilidad y SLOs](docs/observability.md) |

Explora el [centro completo de documentación](docs/README.md) para consultar todos los manuales oficiales.

<!-- section:license -->
## Contribución y licencia

Lee [CONTRIBUTING.md](CONTRIBUTING.md) antes de enviar cambios. Mantén
sincronizadas las tres homepages, los ejemplos y los diagramas generados;
consulta el [mantenimiento visual del README](docs/readme-visuals.md).

El código propio de SupaCloud usa Apache License 2.0 (`Apache-2.0`). Consulta
[LICENSE](LICENSE) y [NOTICE](NOTICE). Los componentes de terceros conservan
sus propias licencias.
