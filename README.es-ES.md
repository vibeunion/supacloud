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
| Ejecutar un backend local-first o pequeño | [SupaCloud Lite](packages/supacloud-lite/README.md) | Bun + PGlite, un proyecto por proceso y su propio límite de almacenamiento y recuperación. |
| Operar muchos proyectos aislados | [Operaciones de plataforma](docs/platform-operations.md) | Pigsty, Management API, Web Console, ciclo de vida, entrega y recuperación operativa. |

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

Para un despliegue local o pequeño de un solo proyecto:

```bash
bun add @supacloud/lite
bunx supacloud-lite start
```

Usa la clave anónima con `@supabase/supabase-js`; nunca pongas una clave
service-role en el navegador. El estado de Lite vive en `.supacloud-lite/`.
Lee sus [límites de compatibilidad y recuperación](packages/supacloud-lite/README.md)
antes de usarlo como servicio persistente.

<!-- section:architecture -->
## Arquitectura

### De las declaraciones a la ejecución

![El flujo de la aplicación pasa de declaraciones TypeScript por compilación estática hasta contratos generados y un host Elysia, mientras los servicios de negocio siguen siendo propiedad de la aplicación.](docs/assets/readme/build-runtime.es-ES.svg)

`@supacloud/app` describe módulos, proveedores, comandos y contratos de rutas.
`@supacloud/compiler` analiza el grafo y emite fábricas y contratos planos.
`@supacloud/elysia` conecta los módulos compilados con un host HTTP. El host
sigue instalando Elysia; esta capa no afirma compatibilidad con cualquier
framework ni corrección de negocio por el hecho de compilar.

### De la solicitud al almacenamiento aislado

![Las solicitudes autorizadas resuelven un projectRef confiable antes de enrutar a un binding S3 propio del proyecto, sin fallback automático entre backends.](docs/assets/readme/project-storage.es-ES.svg)

La plataforma completa resuelve el almacenamiento solo después de autorizar.
Cada proyecto vinculado usa un backend compatible con S3 con endpoint,
credenciales, bucket físico y prefijo raíz propios. Un binding inválido o con
fallos es un error, nunca un fallback al almacenamiento global. Los objetos
existentes requieren el procedimiento de adopción documentado y una ventana de
cambio sin tráfico.

<!-- section:compatibility -->
## Garantías y evidencia

| Límite | Cómo leerlo |
| --- | --- |
| Repositorio frente a versiones | Un merge en `main` no demuestra que se haya publicado un paquete o binario. |
| Framework TypeScript | La tupla exacta de Elysia y schemas está en [compatibility.json](packages/elysia/compatibility.json); la aceptación fechada está en [framework acceptance](docs/framework-acceptance.md). |
| Contratos generados | Actualiza juntos compilador, schemas TypeBox, clientes generados y adaptadores; después ejecuta las [comprobaciones de migración](docs/route-contract-migration.md). |
| Compatibilidad Supabase | La compatibilidad cubre protocolos y flujos documentados y probados; no afirma paridad completa con Supabase Cloud. |
| Garantías del runtime | Las pruebas en memoria no demuestran atomicidad de PostgreSQL ni el comportamiento de un proveedor S3 real. Reintentos y precalentamiento no garantizan exactly-once ni latencia cero. |

Antes de tratar la plataforma completa como infraestructura de producción, lee el
[baseline autoalojado](docs/self-hosted-stable-baseline.md). Antes de dejar que
un agente modifique una aplicación, lee las [rutas doradas de vibecoding](docs/vibecoding-golden-paths.md).

<!-- section:docs -->
## Documentación

| Área | Empieza con |
| --- | --- |
| Desarrollo de aplicaciones con IA | [Rutas doradas](docs/vibecoding-golden-paths.md) · [Application starter](docs/application-starter.md) · [Guía del framework](docs/application-framework.md) |
| Operaciones de plataforma | [Baseline estable](docs/self-hosted-stable-baseline.md) · [Operaciones](docs/platform-operations.md) · [Guía CLI](docs/cli-guide.md) |
| Elección de runtime | [SupaCloud Lite](packages/supacloud-lite/README.md) · [Edge Runtime](docs/edge-runtime-guide.md) · [Funciones en segundo plano](docs/background-functions.md) |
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
