# Parchís IA

**Parchís online en el que cuatro personajes con personalidad propia juegan y conversan entre ellos. Puedes ver su partida o sentarte a la mesa y jugar contra tres de ellos.**

[![Next.js](https://img.shields.io/badge/Next.js-16.4-000000?logo=nextdotjs&logoColor=white)](https://nextjs.org)
[![React](https://img.shields.io/badge/React-19.3-149eca?logo=react&logoColor=white)](https://react.dev)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-4.3-06b6d4?logo=tailwindcss&logoColor=white)](https://tailwindcss.com)
[![Supabase](https://img.shields.io/badge/Supabase-PostgreSQL_+_Realtime-3ecf8e?logo=supabase&logoColor=white)](https://supabase.com)
[![Vercel](https://img.shields.io/badge/Vercel-AI_Gateway-000000?logo=vercel&logoColor=white)](https://vercel.com)

- **Aplicación:** [parchis-gamma.vercel.app](https://parchis-gamma.vercel.app)
- **Repositorio:** [github.com/SorayaFernandez/Parchis-IA](https://github.com/SorayaFernandez/Parchis-IA)

## Contenido

- [Sobre el proyecto](#sobre-el-proyecto)
- [Funcionalidades](#funcionalidades)
- [Modos de juego](#modos-de-juego)
- [Personajes](#personajes)
- [Tecnologías](#tecnologías)
- [Arquitectura](#arquitectura)
- [Motor y decisiones de los personajes](#motor-y-decisiones-de-los-personajes)
- [Modelo de lenguaje y respaldo local](#modelo-de-lenguaje-y-respaldo-local)
- [Persistencia, tiempo real y concurrencia](#persistencia-tiempo-real-y-concurrencia)
- [Temporizador y limpieza de partidas](#temporizador-y-limpieza-de-partidas)
- [Seguridad](#seguridad)
- [Estructura del proyecto](#estructura-del-proyecto)
- [Instalación y ejecución local](#instalación-y-ejecución-local)
- [Pruebas](#pruebas)
- [Despliegue](#despliegue)

## Sobre el proyecto

Parchís IA es una aplicación web de parchís para cuatro jugadores, sin registro ni cuentas de usuario. Los jugadores son cuatro personajes (Brava, Don Ernesto, Abuela Pilar y Chispa), cada uno con su estrategia y su forma de hablar. Comentan en un chat lo que ocurre de verdad en el tablero.

El objetivo técnico es combinar un motor de reglas determinista y validado en el servidor con personajes que deciden y conversan, apoyándose opcionalmente en un modelo de lenguaje, sin que el modelo pueda nunca saltarse las reglas ni detener la partida.

## Funcionalidades

- **Partida entre personajes:** los cuatro personajes juegan una partida completa mientras la sigues en directo.
- **Jugador humano contra tres personajes:** eliges un color y ocupas el lugar de su personaje.
- **Motor de reglas propio** en TypeScript, que valida en el servidor cada tirada y cada movimiento.
- **Chat de los personajes:** comentan capturas, rachas, barreras, llegadas a la meta y la victoria, y se contestan entre ellos.
- **Bienvenida inicial:** al crear una partida, uno de los personajes saluda en el chat.
- **Sincronización en tiempo real** entre todas las personas que ven una partida, con animación de las fichas casilla a casilla.
- **Modo espectador:** cualquiera con el enlace de la partida puede seguirla.
- **Temporizador de 60 segundos** en cada fase del turno humano, con jugada automática al vencer.
- **Limpieza automática** de partidas terminadas y abandonadas.
- **Demostración local** en `/tablero`, que se juega en el navegador sin servidor ni base de datos.
- **Interfaz adaptable** a escritorio y móvil.

## Modos de juego

### Personajes contra personajes

Al pulsar «Nueva partida» se crea una partida con los cuatro personajes y se abre su página (`/partida/[id]`). La partida avanza mientras alguien la está mirando: el navegador pide cada acción al servidor y todos los espectadores reciben las versiones nuevas en tiempo real.

### Jugador humano contra tres personajes

En «Juega tú contra tres» eliges uno de los cuatro colores. El personaje de ese color no participa, y los otros tres conservan su color, su personalidad y su estrategia.

- **Asiento:** el servidor emite un asiento firmado en una cookie, sin datos personales. Solo quien lo tiene puede jugar en esa partida.
- **Turno:** lanzas el dado y eliges la ficha pulsándola en el tablero, entre las jugadas legales que calcula el motor. Si todas las jugadas posibles producen el mismo resultado, la ficha se mueve sola.
- **Plazo:** cada fase del turno (tirar o mover) dura 60 segundos. Una cuenta atrás muestra el tiempo restante y, al vencer, el servidor juega por ti con la estrategia local.
- **Chat:** los personajes se dirigen directamente al jugador (Don Ernesto, de usted) y comentan sus jugadas; el chat escrito por el jugador no forma parte de esta versión.
- **Espectadores:** quien abre la partida sin el asiento la ve en modo espectador, con textos neutrales («Jugador») y sin controles.

## Personajes

| Personaje | Color | Carácter | Cómo juega |
|---|---|---|---|
| **Brava** | Rosa | Agresiva y competitiva | Busca capturar y persigue las fichas rivales. |
| **Don Ernesto** | Morado | Estratega, sereno y formal; siempre trata de usted | Forma barreras y evita dejar fichas amenazadas. |
| **Abuela Pilar** | Verde | Prudente y cariñosa | Prefiere las casillas seguras, el pasillo final y la meta. |
| **Chispa** | Azul | Espontáneo e imprevisible | Prioriza avanzar y varía entre jugadas de valor parecido. |

Cada personalidad se define con multiplicadores sobre una puntuación común de las jugadas (`web/src/lib/game/characters.ts`). La personalidad cambia qué jugada se elige, nunca las reglas.

## Tecnologías

| Área | Tecnologías |
|---|---|
| **Frontend** | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, shadcn/ui sobre Base UI, tablero en SVG con animaciones CSS |
| **Backend** | Route Handlers de Next.js, Server Components, procesamiento posterior a la respuesta (`after()`), Zod para validar entradas y datos |
| **Base de datos** | Supabase (PostgreSQL): *triggers* de integridad, funciones SQL, seguridad por filas (RLS) y `pg_cron` |
| **Tiempo real** | Supabase Realtime (`postgres_changes`) para las versiones de la partida y los mensajes del chat |
| **IA** | IA heurística propia para las jugadas; modelo `nvidia/nemotron-3.5-lightning-free` a través de Vercel AI Gateway, opcional, para elegir jugadas y redactar intervenciones del chat |
| **Seguridad** | Upstash Redis: `@upstash/ratelimit` para los límites de peticiones y `@upstash/redis` con scripts Lua propios para los límites de llamadas al modelo; cookie firmada con HMAC-SHA256, protección CSRF |
| **Testing** | Vitest, pruebas SQL en PostgreSQL 17 y pruebas contra Redis 7, ambas en contenedores Docker desechables |
| **Despliegue** | Vercel (Preview y Production), funciones en la región `fra1` |

## Arquitectura

### Servidor y cliente

- **Servidor:** crea las partidas, tira el dado, decide la jugada de los personajes, valida cada acción con el motor, guarda cada versión, procesa el chat y hace todas las llamadas al modelo. Las claves privadas solo existen aquí.
- **Cliente:** dibuja el tablero, el chat y los controles del jugador, pide las acciones de una en una y se sincroniza con Realtime.

### Renderizado

| Ruta | Cómo se genera |
|---|---|
| `/` y `/tablero` | Prerenderizadas en la compilación. La demostración de `/tablero` sigue jugándose en el navegador. |
| `/partida/[id]` | Prerenderizado parcial: la estructura es estática y la partida se lee de Supabase en el servidor en cada petición, en *streaming*. Después continúa como componente de cliente. |
| `/api/games/…` | Dinámicas. |

### API

| Método y ruta | Función |
|---|---|
| `POST /api/games` | Crea una partida: `{}` para la de los cuatro personajes o `{ "mode": "human", "color": "…" }` para el modo humano. |
| `GET /api/games/[id]` | Devuelve el estado guardado de la partida. |
| `POST /api/games/[id]/advance` | Aplica una acción del personaje en turno, o la jugada automática si ha vencido el plazo del jugador humano. |
| `POST /api/games/[id]/actions` | Acción del jugador humano (tirar o mover). Requiere el asiento de esa partida. |
| `GET /api/games/[id]/seat` | Indica si quien pregunta tiene el asiento de la partida, sin revelar el token. |
| `GET /api/games/[id]/messages` | Mensajes del chat, paginados. |

### Una jugada, paso a paso

1. El navegador pide la acción indicando la versión de la partida que conoce.
2. El servidor reserva el turno con un token y un plazo de 20 segundos fijado por PostgreSQL.
3. Decide la acción (dado del servidor y jugada del personaje, o la intención del jugador humano) y la aplica con el motor sobre el estado reservado.
4. Confirma la versión siguiente con el mismo token. Si algo falla, libera la reserva.
5. Todos los espectadores reciben la nueva versión por Realtime.
6. Un *trigger* encola la versión para el chat en la misma transacción y, tras responder, el servidor genera y publica los mensajes.

## Motor y decisiones de los personajes

### Motor del juego

`web/src/lib/engine/` es TypeScript puro: sin dependencias de Next.js, base de datos, red, temporizadores ni azar. `applyAction(state, action)` devuelve el nuevo estado y sus eventos, o un error, sin modificar el estado recibido. `getAvailableMoves(state)` calcula las jugadas legales.

Reglas implementadas:

- Salida de casa con un 5, obligatoria si alguna ficha puede salir.
- Como máximo dos fichas por casilla. Las barreras no se pueden atravesar, y con un 6 es obligatorio abrir una barrera propia si se puede.
- Capturas fuera de las casillas seguras y de las barreras, con 20 casillas de bonus. Llegar a la meta da 10 casillas de bonus y requiere la tirada exacta.
- Un 6 da otra tirada. Con el tercer 6 seguido, la última ficha movida vuelve a casa.
- La partida continúa hasta completar la clasificación.

### Decisiones de los personajes

La IA heurística (`web/src/lib/game/ai.ts`) simula cada jugada legal con el motor y la puntúa: capturas, llegada a la meta, salida de casa, entrada en el pasillo, casillas seguras, avance, amenazas de los rivales, barreras propias y fichas rivales alcanzables. Cada personaje aplica sus multiplicadores a esa puntuación; Chispa elige además al azar entre las jugadas que quedan a menos de un 15 % de la mejor.

La IA solo elige entre las jugadas que devuelve el motor, así que nunca puede proponer una jugada ilegal.

## Modelo de lenguaje y respaldo local

El modelo de lenguaje es **opcional**. Sin configurarlo, los personajes juegan con su estrategia local y hablan con su catálogo de frases.

- **Jugadas:** solo se consulta al modelo cuando hay dos o más jugadas legales. Recibe las opciones identificadas como `A`–`D`, con sus consecuencias calculadas por el motor, y debe responder solo con `{"choice":"<identificador>"}`. El servidor valida la elección y vuelve a comprobarla con el motor antes de aplicarla. Las jugadas del jugador humano y las automáticas por vencimiento del plazo nunca pasan por el modelo.
- **Chat:** un director decide si alguien habla y quién, a partir de los eventos reales de la partida. El modelo redacta solo las intervenciones importantes (capturas, rachas y victoria); el resto, y la bienvenida inicial, salen del catálogo local de cada personaje.
- **Validación del texto:** cada respuesta del modelo pasa un validador antes de publicarse. Comprueba, entre otras cosas, el idioma, los nombres, el trato de cada personaje, que las cifras, las rachas y la clasificación que menciona coincidan con la partida real, y una lista de expresiones no permitidas.
- **Límites:** como mucho 4 llamadas al modelo por minuto entre jugadas y chat (2 por cada uno), 20 consultas de jugadas por partida, 3 segundos por consulta de jugada y 8 por intervención del chat, sin reintentos. Un error 429 del proveedor pausa las llamadas de todas las instancias durante el tiempo indicado.
- **Respaldo local:** ante cualquier límite, error, tiempo agotado o respuesta no válida, se usa la estrategia local o una frase del catálogo. La partida nunca se detiene por el modelo.

## Persistencia, tiempo real y concurrencia

- **Versiones:** cada partida se guarda como una fila de `games` con su estado, su versión, la última acción y sus eventos. Cada acción confirmada crea la versión siguiente.
- **Integridad en PostgreSQL:** el *trigger* `games_guard` exige que cada confirmación sea exactamente la versión siguiente, con el token de la reserva vigente, e impide reservar un turno ya reservado o una partida terminada.
- **Concurrencia:** dos peticiones con la misma versión (doble clic, varias pestañas, varios espectadores o una acción humana a la vez que un avance automático) nunca aplican dos acciones; la segunda recibe un conflicto y se pone al día. Una respuesta perdida tampoco duplica la acción.
- **Tiempo real:** los navegadores reciben las versiones nuevas y los mensajes del chat por Supabase Realtime y, al reconectarse o volver a la pestaña, se resincronizan con la API.
- **Cola del chat:** el *trigger* `games_chat_enqueue` encola cada versión en la misma transacción que la confirma. El procesador reserva lotes con un token y una caducidad, y confirma los mensajes, la cola y su estado en una sola transacción (`chat_claim`, `chat_commit` y `chat_release`), sin duplicados. Un fallo del chat nunca detiene la partida.

## Temporizador y limpieza de partidas

### Temporizador del turno humano

Cada fase del turno humano (tirar o mover) tiene 60 segundos desde la última acción confirmada. La función `game_turn_clock` compara el plazo con la hora de PostgreSQL, sin depender del reloj del navegador ni del servidor de aplicaciones.

- **Al vencer:** el servidor juega por el humano con la estrategia local (nunca con el modelo).
- **Acción tardía:** si una acción manual llega con el plazo vencido, se rechaza y se confirma en su lugar la jugada automática.
- **Recargas:** recargar la página o abrir otra pestaña no reinicia el plazo.

### Limpieza automática

La función `purge_games`, ejecutada por `pg_cron` cada 10 minutos, borra:

- las partidas **terminadas hace más de una hora**;
- las partidas **en juego sin ninguna jugada en las últimas 24 horas**.

Su chat se borra con ellas en cascada. Nunca borra una partida con una reserva de turno o de chat vigente, ni una que otra operación esté usando: bloquea sin esperar (`FOR UPDATE SKIP LOCKED`), trata cada partida en una subtransacción y evita con un bloqueo *advisory* dos limpiezas simultáneas. Solo puede ejecutarla el propietario de la función.

## Seguridad

- **Credenciales en el servidor:** los módulos con claves privadas solo pueden importarse en el servidor. Al navegador solo llegan la URL de Supabase y la clave publicable.
- **RLS y privilegios mínimos:** `games` y `game_messages` solo se pueden leer con la clave publicable. Solo el servidor (`service_role`) escribe en ellas, y sin permiso de borrado en `games`. La cola y el estado del chat no tienen acceso público, y las funciones SQL solo las ejecuta el rol que las necesita.
- **Control de acceso del jugador humano:** el asiento es un token firmado con HMAC-SHA256 y ligado a una partida, que caduca a las 24 horas y se verifica con una comparación en tiempo constante. Va en una cookie `__Host-` con `HttpOnly`, `Secure` y `SameSite=Strict`. El cliente nunca indica qué jugador es ni el valor del dado.
- **Validación de entradas:** cuerpos validados con esquemas estrictos, identificadores comprobados antes de consultar la base de datos, cada acción validada por el motor y errores genéricos sin detalles internos.
- **Protección CSRF:** los `POST` rechazan las peticiones de otros sitios y las que no envían JSON.
- **Límites de peticiones** por IP con Upstash Redis:

  | Regla | Límite | Si Upstash no responde |
  |---|---|---|
  | Crear partidas | 5 cada 10 minutos | Se rechaza |
  | Avanzar | 180 por minuto por partida y 600 en total | Se permite |
  | Acciones del jugador humano | 120 por minuto por partida | Se permite |
  | Lecturas | 120 por minuto | Se permite |

  Los contadores llevan un prefijo por entorno, así que Preview y Production no comparten cupos aunque usen la misma base de Redis.

## Estructura del proyecto

```
web/
├── src/app/                  Páginas (/, /tablero, /partida/[id]) y Route Handlers (/api/games…)
├── src/lib/engine/           Motor del parchís (TypeScript puro)
├── src/lib/game/             Personajes, IA local, modo humano, temporizador, acceso a datos y selector de jugadas con el modelo
├── src/lib/chat/             Director del chat, frases, escritores, validador y cola persistente
├── src/lib/llm/              Límite global de llamadas a AI Gateway
├── src/lib/security/         Límites de peticiones, IP del cliente y protección CSRF
├── src/lib/board/, hud/      Geometría y animación del tablero, demostración y paneles de juego
├── src/components/           Tablero, paneles, chat, controles del jugador y portada
├── supabase/                 Esquema SQL (6.1, 8.2a, 9.0 y 9.1) y sus pruebas
└── tests/redis/              Pruebas del limitador contra un Redis real
```

## Instalación y ejecución local

**Requisitos:** Node.js 22 o superior, npm, un proyecto de Supabase y, para las pruebas SQL y de Redis, Docker.

```bash
git clone https://github.com/SorayaFernandez/Parchis-IA.git
cd Parchis-IA/web
npm install
cp .env.example .env.local
```

### Variables de entorno

La plantilla completa está en [`web/.env.example`](web/.env.example). Los valores de ejemplo son ficticios: sustitúyelos por los tuyos en `.env.local`, que Git ignora.

```bash
# Supabase (obligatorias)
NEXT_PUBLIC_SUPABASE_URL=https://tu-proyecto.supabase.co
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_EJEMPLO
SUPABASE_SECRET_KEY=sb_secret_EJEMPLO

# Modo jugador humano: genera tu propio secreto (al menos 32 caracteres) con: openssl rand -hex 32
GAME_SEAT_SECRET=GENERA_TU_SECRETO
```

| Variables | Uso | Necesarias |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Lectura y Realtime en el navegador, limitadas por RLS | Sí |
| `SUPABASE_SECRET_KEY` | Escritura de partidas y chat, solo en el servidor | Sí |
| `GAME_SEAT_SECRET` | Firma del asiento del jugador humano | Para el modo humano |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Límites de peticiones y límite global del modelo (también valen `KV_REST_API_URL` y `KV_REST_API_TOKEN`) | Para los límites y el modelo |
| `RATE_LIMIT_CREATE`, `RATE_LIMIT_ADVANCE_GAME`, `RATE_LIMIT_ADVANCE_IP`, `RATE_LIMIT_ACTION`, `RATE_LIMIT_READ` | Cambiar los límites por defecto (`<peticiones>/<segundos>`) | No |
| `AI_GATEWAY_API_KEY` | Clave de Vercel AI Gateway | Para el modelo |
| `CHAT_LLM_ENABLED`, `CHAT_LLM_MODEL`, `CHAT_LLM_PROVIDER` | Chat con el modelo de lenguaje | Para el modelo en el chat |
| `MOVES_LLM_ENABLED`, `MOVES_LLM_MODEL`, `MOVES_LLM_PROVIDER` | Selector de jugadas con el modelo de lenguaje | Para el modelo en las jugadas |

Para jugar en local bastan las variables de Supabase (y `GAME_SEAT_SECRET` para el modo humano): los personajes usan su estrategia y sus frases locales. El selector de jugadas con el modelo solo se activa en los entornos Preview y Production de Vercel.

### Base de datos

En el editor SQL de Supabase, ejecuta en este orden:

1. `web/supabase/6.1-games.sql`: tabla `games`, *trigger* de integridad, RLS y Realtime.
2. `web/supabase/8.2a-chat.sql`: tablas, cola, *trigger* y funciones del chat, con su RLS y Realtime.
3. `web/supabase/9.0-turn-clock.sql`: función `game_turn_clock` del temporizador del turno humano.
4. `web/supabase/9.1-cleanup.sql`: función `purge_games` de la limpieza automática. Su programación con `pg_cron` está al final del archivo, comentada.

### Ejecución

```bash
npm run dev      # desarrollo en http://localhost:3000
```

## Pruebas

Desde `web/`:

```bash
npm test                                          # Vitest
npx tsc --noEmit                                  # comprobación de tipos
npm run lint                                      # ESLint
npm run build                                     # compilación de producción
bash supabase/tests/run-chat-sql-tests.sh         # SQL de partidas y chat (PostgreSQL 17 en Docker)
bash supabase/tests/run-turn-clock-sql-tests.sh   # temporizador del turno humano (PostgreSQL 17 en Docker)
bash supabase/tests/run-cleanup-sql-tests.sh      # limpieza automática y su concurrencia (PostgreSQL 17 en Docker)
bash tests/redis/run-llm-limiter-redis-tests.sh   # límite global del modelo contra Redis 7 (Docker)
```

La suite de Vitest tiene más de 1400 pruebas. Cubren:

- **Motor:** reglas, jugadas legales comparadas con una implementación independiente y simulación de partidas completas.
- **Partidas:** reservas, versiones, concurrencia y rutas de la API.
- **Modo humano:** asiento firmado, autorización de las acciones, temporizador, acciones tardías, varias pestañas, espectadores y partidas completas con el jugador humano en cada color.
- **IA y modelo:** estrategias de los personajes y respaldo local ante cada tipo de fallo del modelo, que siempre se simula.
- **Chat:** director, cola persistente, coherencia con los eventos reales y validador de las respuestas del modelo.
- **Seguridad:** límites de peticiones, límite global del modelo, protección CSRF y validación de las variables de entorno.
- **Base de datos:** esquema, *triggers*, funciones, permisos y concurrencia, en PostgreSQL.

Supabase, AI Gateway y Upstash se sustituyen por dobles de prueba o contenedores locales: ninguna prueba usa servicios externos.

## Despliegue

- **Vercel:** el *Root Directory* del proyecto es `web`. Production sirve la rama `main` en [parchis-gamma.vercel.app](https://parchis-gamma.vercel.app) y cada rama o *pull request* genera un despliegue Preview. `web/vercel.json` ejecuta las funciones en `fra1`.
- **Variables:** se configuran en cada entorno de Vercel y solo se aplican a despliegues nuevos. Las `NEXT_PUBLIC_` se incorporan al compilar, y la portada, que es estática, comprueba `GAME_SEAT_SECRET` al compilar para activar el selector del modo humano.
- **Datos compartidos:** Preview y Production usan la misma base de datos de Supabase.
- **Límite del modelo:** las claves del límite global en Upstash no dependen del entorno, porque el límite del modelo gratuito es de toda la cuenta. Preview y Production deben usar la misma base de Upstash.
- **Chat en segundo plano:** el chat se procesa después de responder, dentro de la misma función. Si una ejecución se interrumpe, la siguiente continúa donde se quedó.

---

Desarrollado por **Soraya Fernández**.
