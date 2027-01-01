# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Construye aplicaciones de negocio tipadas con IA y opera proyectos aislados en infraestructura bajo tu control.**

SupaCloud combina un plano de control y datos multi-proyecto escrito en Rust con
una capa opcional de ingeniería de aplicaciones en tiempo de compilación. La
plataforma gestiona el aislamiento por proyecto en PostgreSQL, Release Sagas
atómicas, enrutamiento con Pingap, observabilidad, actualizaciones y
recuperación. La capa de aplicación ofrece a desarrolladores y agentes de IA una
estructura TypeScript + ZModel determinista, generación estática AOT, más de 200
diagnósticos del compilador y verificación acotada al alcance modificado.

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
objetos. La plataforma posee el aislamiento por tenant (`supa_<ref>`), los
límites criptográficos, la activación inmutable de artefactos y la operación del
host. SupAuth sigue disponible como autoridad externa de identidad mediante JWKS
asimétrico para no duplicar directorios de usuarios.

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

Elige Full Platform cuando necesites aislamiento multi-proyecto, ciclo de vida
independiente de GoTrue/Postrust o gobernanza operativa compartida. Elige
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
para elegir plantilla (`minimal`, `client`, `command`, `model-command`) y nivel
de gobernanza (`starter`, `standard`, `enterprise`).

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

El `app init` predeterminado (`minimal`, alias `app`) instala `@supacloud/app`,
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
aspectos estáticos; `@supacloud/compiler` aplica Fabrics de arquitectura
(`SC1xxx`–`SC9xxx`) y emite fábricas monomórficas zero-eval, decodificadores
TypeBox AOT, serializadores JSON de una pasada, row mappers SQL estáticos y clientes tipados;
`@supacloud/host` ejecuta los módulos directamente sobre `Bun.serve`
con gobernanza `publishAot` progresiva de tres niveles (`false` -> `"compatible"` -> `true` / `aotProfile`: `"compatible"` | `"aot-compatible"` | `"strict"`) y derivación Stage-2 (`compatible` / `aot-compatible` / `native-aot`, o `js-bundle` / `native-aot` / `auto` en plataforma). Ver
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
Baseline medido en CI cloud (2026-12-31, commit `761a6e8e2`, 4 vCPU AMD EPYC 9V45 96-Core Processor en `linux/x64`, 5 rondas rotadas × 10,000 solicitudes/escenario, Go keep-alive loadgen concurrencia 64, warmup 1,000, 0 errores):

| Ruta | Runtime / artefacto | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 87.18 MiB)` | 83,643 (1.97 ms) | 96,957 | 98,349 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 81,457 (2.04 ms) | 95,047 | 99,726 |
| Hono 5 | `Bun 1.5.0 (hono 5.0.5)` | 74,130 (1.76 ms) | 90,729 | 89,120 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 74,099 (2.07 ms) | 88,253 | 95,347 |
| Gin | `Go version binary (gin 1.11.0, 29.81 MiB)` | 68,160 (2.69 ms) | 74,376 | 77,181 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 38,338 (3.32 ms) | 61,560 | 57,924 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 28,738 (3.29 ms) | 45,510 | 47,795 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 18,299 (5.50 ms) | 29,951 | 34,251 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 17,265 (5.09 ms) | 21,623 | 32,414 |
<!-- benchmark-table:end -->

Todas las rutas validan el mismo contrato de entrada y sondas de borde antes de
medir; se excluye el transporte crudo sin validación. Los datos proceden de
[framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json)
y se actualizan mediante PR automático en CI tras publicar paquetes principales.
Consulta [framework-performance-benchmark.md](docs/framework-performance-benchmark.md)
y [benchmarks/framework-comparison/README.md](benchmarks/framework-comparison/README.md)
para reproducirlo localmente. Las cifras miden solo sobrecarga HTTP loopback,
sin base de datos, TLS, autenticación ni I/O de disco.

<!-- section:compatibility -->
## Garantías y evidencia

| Límite | Cómo interpretarlo |
| --- | --- |
| Repositorio frente a releases | Fusionar en `main` no implica publicación de paquetes ni despliegue en producción (`合码≠上线`). `docker/self-host` ejecuta un único GoTrue y Postrust y no demuestra aislamiento multi-proyecto en Pigsty. Las puertas 2–4 y HA exigen evidencia fechada en un host real; consulta el [baseline estable](docs/self-hosted-stable-baseline.md). |
| Baseline Pigsty y PostgreSQL | Las instalaciones nuevas fijan Pigsty `v4.7.0` con PostgreSQL 19 (`PG_VERSION=19`). Sigue la [guía de actualización de PostgreSQL y Pigsty](docs/postgres-major-upgrade.md). |
| Compatibilidad y retirada | Las retiradas automáticas por versión del compilador (codemods `supacloud-compiler migrate --write` para `SC9001`–`SC9009`), épocas de Edge Runtime e interruptores de tráfico cero siguen la [política de compatibilidad y deprecación](docs/compatibility-and-deprecation-policy.md). |
| Contratos generados | Actualiza juntos `@supacloud/compiler`, `@supacloud/app`, `@supacloud/host`, `@supacloud/db` y `generated/`, verificando ausencia de deriva con `supacloud-compiler check`. |
| Clientes y CLI de Supabase | La compatibilidad cubre los protocolos REST, Auth, Storage, Realtime, Functions y PGMQ documentados y probados, no todos los servicios comerciales de Supabase Cloud. |
| Standalone | Auth en proceso de Standalone está orientado a desarrollo local y despliegues de un proyecto; usa Full Platform cuando requieras un runtime GoTrue independiente. |
| Garantías de ejecución | Las pruebas en memoria no demuestran atomicidad de PostgreSQL ni proveedores S3 reales. El precalentamiento y los reintentos mitigan fallos transitorios sin prometer latencia cero incondicional. |

<!-- section:docs -->
## Documentación

| Área | Empieza con |
| --- | --- |
| Visión general y límites | [Introducción al proyecto](docs/project-introduction.md) · [Baseline estable](docs/self-hosted-stable-baseline.md) · [SupaCloud frente a Supabase](docs/supacloud-vs-supabase.md) |
| Arquitectura y plano Rust | [Arquitectura multi-tenant](docs/architecture-multi-tenant.md) · [Operaciones Rust y Release Saga](docs/rust-ops-cutover.md) · [AOP estático](docs/architecture/static-aop.md) · [Fabrics Metalama](docs/architecture/metalama-alignment.md) |
| Instalación y operación | [Perfiles de despliegue](docs/deployment-profiles.md) · [Entrega offline air-gap](docs/offline-airgap-delivery.md) · [Operaciones de plataforma](docs/platform-operations.md) · [Referencia de entorno](docs/environment-reference.md) · [Actualización a PostgreSQL 19](docs/postgres-major-upgrade.md) |
| Aplicación y base de datos | [Rutas doradas Vibecoding](docs/vibecoding-golden-paths.md) · [Framework de aplicaciones](docs/application-framework.md) · [Gobernanza de base de datos](docs/database-governance.md) · [Códigos diagnósticos](docs/errors/README.md) |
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
