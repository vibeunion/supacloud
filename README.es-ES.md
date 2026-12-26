# SupaCloud

[English](README.md) | [简体中文](README.zh-CN.md) | [Español](README.es-ES.md)

**Construye aplicaciones de negocio tipadas con IA y ejecuta proyectos aislados en infraestructura bajo tu control.**

SupaCloud combina un plano de control autoalojado para varios proyectos con una
capa opcional de ingeniería de aplicaciones. El plano de control gestiona
aislamiento, entrega, observabilidad, actualizaciones y recuperación. La capa
de aplicaciones ofrece a un agente de IA una estructura estable, generadores,
diagnósticos del compilador y verificación del alcance cambiado.

[Empezar con vibecoding](#inicio-rápido) · [Elegir un límite](#elige-tu-límite) · [Entender la arquitectura](#arquitectura) · [Leer la documentación](#documentación)

El README en inglés es la fuente canónica. Consulta la [política de traducción](docs/translation-policy.md)
para las reglas de sincronización y los límites de evidencia.

![SupaCloud separa la plataforma multi-proyecto, la ingeniería de aplicaciones opcional y el runtime Lite de un solo proyecto en límites operativos claros.](docs/assets/readme/overview.es-ES.svg)

<!-- section:goals -->
## Para qué sirve SupaCloud

SupaCloud está pensado para equipos que quieren la velocidad del desarrollo
asistido por IA sin permitir que un agente invente la estructura, los límites de
autorización o los pasos de entrega en cada tarea.

| Necesidad | SupaCloud ofrece |
| --- | --- |
| Empezar una funcionalidad rápido | Un proyecto TypeScript convencional, generadores y una entrada única `supacloud app`. |
| Acotar el trabajo de la IA | `app context` genera un grafo de módulos redactado y un task pack; el agente no necesita escanear todo el repositorio. |
| Detectar errores pronto | Contratos estáticos, diagnósticos del compilador, esquemas de runtime y verificación enfocada. |
| Operar proyectos reales | Un plano de control autoalojado para aislamiento, entrega, logs, actualizaciones y recuperación. |

La aplicación posee la política de negocio, las relaciones y la autorización a
nivel de objeto. La plataforma posee el aislamiento de proyectos y la
integración de infraestructura. SupAuth sigue siendo una dependencia externa
de identidad; SupaCloud no obliga a cada aplicación a reconstruir un sistema de
usuarios.

<!-- section:choose -->
## Elige tu límite

Son límites complementarios, no ediciones intercambiables:

| Qué haces | Empieza aquí | Qué posee |
| --- | --- | --- |
| Construir una aplicación tipada con IA | [Application starter](docs/application-starter.md) | `@supacloud/app`, compilador, adaptador Elysia, contratos generados y ciclo local. |
| Ejecutar un backend local-first o pequeño | [SupaCloud Standalone](#supacloud-lite) | Binario único en Rust (`crates/standalone`) + PostgreSQL por Unix Socket + worker BunJS integrado; un proyecto por proceso. |
| Operar muchos proyectos aislados | [Operaciones de plataforma](docs/platform-operations.md) | Pigsty, Management API, Web Console, ciclo de vida, entrega y recuperación operativa. |
| Instalar en un host Linux con air-gap | [Entrega offline air-gap](docs/offline-airgap-delivery.md) | Paquetes completos firmados para amd64/arm64, PostgreSQL incluido o externo, actualizaciones y rollback offline. |

Usa la plataforma completa cuando necesites un plano de control compartido o un
runtime GoTrue independiente. Usa Lite cuando un solo proceso sea el límite
operativo correcto. La capa de aplicaciones puede apuntar a cualquiera de los
dos, pero el starter generado no es por sí mismo identidad, base de datos ni
sistema de despliegue de producción.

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

La estructura generada es deliberadamente sencilla: `src/application.ts`,
`src/app.module.ts`, `src/features/`, `src/shared/` y `generated/`. Mantén las
funcionalidades de negocio en `src/features/`; `generated/` es salida del
compilador y no debe editarse a mano.

### 2. Usa el ciclo local acotado

```bash
supacloud app context --format json > context.json
supacloud app verify --changed --format json
supacloud app doctor --format json > doctor.json
supacloud app fix --from-doctor doctor.json --fix-index 0
```

`context` entrega al agente el grafo relevante y las entradas permitidas.
`verify --changed` usa Git para seleccionar módulos afectados y sus pruebas
colocadas. `doctor` produce diagnósticos estables y un plan de reparación
previsualizable; `fix` solo previsualiza por defecto y nunca adivina permisos.

### 3. Ejecuta la aplicación

```bash
bun run dev
```

Esto es un flujo local, no una prueba de preparación para producción. Conecta
identidad, base de datos, autorización y aceptación de entrega reales antes de
publicar.

### 4. Elige un runtime cuando estés listo

Para una instalación autoalojada completa, revisa el [baseline estable](docs/self-hosted-stable-baseline.md)
y sigue la [guía de operaciones](docs/platform-operations.md):

```bash
curl -fsSL https://raw.githubusercontent.com/vibeunion/supacloud/main/setup.sh | sudo bash
```

El bootstrap procede directamente del repositorio oficial. Un proxy configurado explícitamente solo es un fallback para las descargas posteriores de Release/API. Los artefactos de Release de red requieren verificación de checksum y procedencia.

Para hosts Linux con air-gap, descarga el paquete completo offline firmado desde
[GitHub Releases](https://github.com/vibeunion/supacloud/releases)
(activos `offline-v<version>` para `linux-amd64` y `linux-arm64`, con checksums `.sha256` y la clave pública de confianza) y sigue la
[guía de entrega offline air-gap](docs/offline-airgap-delivery.md). Cada paquete completo incluye los 12 componentes principales, el instalador y `supacloudctl`.

### Construir una aplicación

Usa una versión publicada de la CLI que incluya `app init` y las versiones del framework que genera. La [guía del starter](docs/application-starter.md) distingue la aceptación local de paquetes empaquetados de la publicación en npm.

```bash
npm install -g @supacloud/cli
supacloud app init --root ./my-app --name my-app
cd my-app
bun install
bun run check
```

Esto genera la pila forzada de compilador/Effect (`@supacloud/app`, compilador, Elysia, Effect) con `@supabase/supabase-js` como cliente del plano de datos. No es un despliegue de producción. Para un directorio solo de cliente, usa `supacloud app init --template client`. Sustituye los adaptadores de demo antes de la integración; ejecuta por separado la aceptación de negocio y de base de datos. El aprovisionamiento de Management API no compila este proyecto.

<a id="supacloud-lite"></a>
### Ejecutar SupaCloud Standalone (Binario Único)

Descarga un binario único precompilado (`supacloud-standalone-{linux,macos}-{amd64,arm64}` con `SHA256SUMS`) desde [GitHub Releases](https://github.com/vibeunion/supacloud/releases) (`standalone-v<version>`), o compílalo y ejecútalo desde el código fuente en el directorio del proyecto:

```bash
bun run scripts/build-standalone-single-file.ts --out dist/supacloud
./dist/supacloud start --project-dir .
```

En otra terminal, desde el mismo directorio:

```bash
./dist/supacloud keys --project-dir .
```

Usa la clave anónima con `@supabase/supabase-js`; nunca pongas la clave service-role en código del navegador. El estado predeterminado vive en `.supacloud/`. PostgreSQL nativo se ejecuta mediante un Unix Domain Socket privado `0700` (`listen_addresses=''`), Realtime corre en Rust sin FFI y las Edge Functions usan el worker BunJS + `@supacloud/host` integrado sin requerir `bun` instalado en el host.

<a id="human-entrypoints"></a>
### Usa la CLI correcta

| Comando | Propietario y propósito |
| --- | --- |
| `supacloud` | Usuarios de proyectos: desarrollo, base de datos, funciones, almacenamiento, logs y flujos de frontend. |
| `supacloud-admin` | Operadores: instalación, actualizaciones, diagnósticos SSH y ciclo de vida de proyectos de toda la plataforma. |
| `supacloudctl` | Dispatcher local opcional; no es el binario del servidor. |

`supacloud` está reservado para el binario de servidor compilado en `/usr/local/bin/supacloud`, no es un alias de la CLI de proyectos. Instala ambas CLI locales tras un solo comando con `npm install -g supacloud` (expone `supacloudctl`). Consulta la [guía de la CLI](docs/cli-guide.md) y la [guía de operaciones](docs/platform-operations.md) para la configuración de conexión y la invocación explícita con Bun.

<!-- section:architecture -->
## Arquitectura

### De las declaraciones a la ejecución

![El flujo de la aplicación pasa de declaraciones TypeScript por compilación estática hasta contratos generados y el host nativo Bun.serve (@supacloud/host), mientras los servicios de negocio siguen siendo propiedad de la aplicación.](docs/assets/readme/build-runtime.es-ES.svg)

El acceso a datos del proyecto usa `@supabase/supabase-js`. Los paquetes siguientes son la pila forzada de ingeniería de aplicaciones del `app init` predeterminado (`minimal`). El aprovisionamiento de Management API no compila ni importa esa pila.

`@supacloud/app` declara el modelo de la aplicación; `@supacloud/compiler` lo analiza y emite el cableado AOT estático, decodificadores, serializadores y contratos; `@supacloud/host` aloja los módulos compilados directamente sobre `Bun.serve` nativo **sin dependencia de Elysia en tiempo de ejecución** (`@supacloud/elysia` se mantiene como adaptador opcional compatible con Elysia 2). Los metadatos de la aplicación y los módulos de negocio no importan tipos de frameworks HTTP de terceros. El AOP estático y los contratos DI de estilo Angular existentes están congelados; no añadas pointcuts en tiempo de ejecución ni nuevas API de Angular.

### De la solicitud al almacenamiento aislado

![Las solicitudes autorizadas resuelven un projectRef confiable antes de enrutar a un binding S3 propio del proyecto, sin fallback automático entre backends.](docs/assets/readme/project-storage.es-ES.svg)

La plataforma completa resuelve el almacenamiento solo después de autorizar.
Cada proyecto vinculado usa un backend compatible con S3 con endpoint,
credenciales, bucket físico y prefijo raíz propios. Un binding inválido o con
fallos es un error, nunca un fallback al almacenamiento global. Los objetos
existentes requieren el procedimiento de adopción documentado y una ventana de
cambio sin tráfico.

<!-- section:benchmarks -->
## Benchmark de sobrecarga del framework

![Benchmark en CI cloud comparando 9 frameworks en POST /echo con contratos de validación equivalentes durante 5 rondas rotadas de 10.000 solicitudes.](docs/assets/readme/framework-benchmark.es-ES.svg)

<!-- benchmark-table:start -->
Baseline medido en CI cloud (2026-12-22, commit `18803fd9f`, 4 vCPU AMD EPYC 9V45 96-Core Processor en `linux/x64`, 5 rondas rotadas × 10,000 solicitudes/escenario, Go keep-alive loadgen concurrencia 64, warmup 1,000, 0 errores):

| Ruta | Runtime / artefacto | `POST /echo` req/s (P95) | `GET /params/:id` req/s | `GET /json` req/s |
| --- | --- | ---: | ---: | ---: |
| **SupaCloud Native AOT Binary** | `Bun 1.5.0 (--compile --bytecode --trim, 86.48 MiB)` | 73,246 (2.00 ms) | 75,100 | 85,777 |
| Elysia 2 Native | `Bun 1.5.0 (elysia 2.0.0-rc.9)` | 70,953 (2.16 ms) | 80,191 | 81,428 |
| **SupaCloud Native Host (Bun.serve)** | `Bun 1.5.0 (@supacloud/host)` | 69,034 (2.16 ms) | 78,447 | 87,295 |
| Hono 4 | `Bun 1.5.0 (hono 4.13.18)` | 65,503 (2.04 ms) | 71,587 | 80,164 |
| Gin | `Go version binary (gin 1.11.0, 28.70 MiB)` | 59,355 (3.11 ms) | 66,805 | 68,787 |
| Fastify 5 | `Node 24.22.3 (fastify 5.12.8)` | 39,400 (2.56 ms) | 56,804 | 43,624 |
| NestJS 12 (Platform Node) | `Node 24.22.3 (@nestjs/platform-node 12.3.2)` | 26,858 (3.53 ms) | 35,209 | 58,011 |
| Express 5 | `Node 24.22.3 (express 5.3.0)` | 19,103 (4.82 ms) | 23,506 | 25,859 |
| NestJS 12 (Express) | `Node 24.22.3 (@nestjs/platform-express 12.3.2)` | 13,253 (6.99 ms) | 25,046 | 27,453 |
<!-- benchmark-table:end -->

Cada ruta valida el mismo contrato de solicitud y sondas de borde antes de medir; se excluye el transporte sin validación. Las cifras provienen de [framework-comparison-latest.json](docs/benchmarks/framework-comparison-latest.json) y se actualizan automáticamente mediante un PR de sincronización en CI tras publicar paquetes principales. Consulta la [guía del benchmark](benchmarks/framework-comparison/README.md) para los comandos de reproducción y la metodología con doble generador de carga (`go-loadgen` frente a `node-fetch`). Estos valores miden únicamente la sobrecarga relativa en loopback, sin base de datos, TLS, autenticación ni I/O de producción.

<!-- section:compatibility -->
## Garantías y evidencia

| Límite | Cómo leerlo |
| --- | --- |
| Repositorio frente a versiones publicadas | Un cambio combinado en `main` no demuestra que el paquete o binario correspondiente se haya publicado. Fusionar no es un despliegue de producción. `docker/self-host` (un GoTrue y un Postrust) no demuestra el comportamiento multi-proyecto de Pigsty. Las puertas 2–4 y la alta disponibilidad exigen una pasada fechada en un host real. Consulta la [lista de aceptación](docs/self-hosted-stable-baseline.md). |
| Baseline de instalación Pigsty | Los valores de instalación fijan `v4.7.0` con PostgreSQL 19 (`PG_VERSION=19`). Sigue las [comprobaciones actuales de versión y actualización](docs/upgrade-to-pigsty-4.7.md); los identificadores históricos de migración no son la versión actual. |
| Elysia y schemas | La tupla exacta de beta/versión está en [compatibility.json](packages/elysia/compatibility.json). Los resultados reales están fechados en el [registro de aceptación](docs/framework-acceptance.md); la tupla por sí sola no es un resultado de ejecución. |
| Contratos generados | Actualiza juntos el compilador, los esquemas TypeBox, los clientes generados y los adaptadores de runtime. Regenera y ejecuta las [comprobaciones de migración de contratos](docs/route-contract-migration.md). |
| Clientes y CLI de Supabase | La compatibilidad cubre los protocolos y flujos documentados y probados, no todas las funciones de Supabase Cloud ni cada versión upstream. |
| Lite | Auth en proceso no demuestra compatibilidad completa con GoTrue. Usa la plataforma completa cuando necesites un runtime GoTrue independiente. |
| Garantías del runtime | Las pruebas en memoria no demuestran la atomicidad de PostgreSQL ni el comportamiento de un proveedor S3 real. El precalentamiento y los reintentos son mecanismos, no garantías incondicionales de latencia cero o entrega sin pérdidas. |

<!-- section:docs -->
## Documentación

| Área | Empieza con |
| --- | --- |
| Desarrollo de aplicaciones con IA | [Rutas doradas](docs/vibecoding-golden-paths.md) · [Application starter](docs/application-starter.md) · [Guía del framework](docs/application-framework.md) |
| Operaciones de plataforma | [Baseline estable](docs/self-hosted-stable-baseline.md) · [Operaciones](docs/platform-operations.md) · [Entrega offline air-gap](docs/offline-airgap-delivery.md) · [Guía CLI](docs/cli-guide.md) |
| Elección de runtime | [SupaCloud Standalone](#supacloud-lite) · [Edge Runtime](docs/edge-runtime-guide.md) · [Funciones en segundo plano](docs/background-functions.md) |
| Datos y entrega | [Gobernanza de base de datos](docs/database-governance.md) · [S3 por proyecto](docs/project-scoped-s3.md) · [Alojamiento frontend](docs/frontend-hosting.md) |
| Fiabilidad y recuperación | [Observabilidad](docs/observability.en.md) · [Backups y PITR](docs/pigsty-backup-operations.md) · [Evidencia de release](docs/release-evidence.md) |

El [índice completo](docs/README.md) conserva APIs, migraciones, registros de
arquitectura y referencias de troubleshooting.

<!-- section:license -->
## Contribución y licencia

Lee [CONTRIBUTING.md](CONTRIBUTING.md) antes de enviar cambios. Mantén
sincronizadas las tres homepages, los ejemplos y los diagramas generados;
consulta el [mantenimiento visual del README](docs/readme-visuals.md).

El código propio de SupaCloud usa Apache License 2.0 (`Apache-2.0`). Consulta
[LICENSE](LICENSE) y [NOTICE](NOTICE). Los componentes de terceros conservan
sus propias licencias.
