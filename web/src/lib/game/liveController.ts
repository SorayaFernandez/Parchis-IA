// Controlador de una partida en directo en el navegador (sin React; dependencias inyectadas).
// - Avanza la partida con POST /api/games/[id]/advance: UNA petición a la vez, solo cuando lo
//   recibido ya se ha mostrado (animación terminada) y tras una pausa. El servidor garantiza que
//   una versión no se avanza dos veces (versión + reserva); aquí se evita además pedirlo en vano.
// - Recibe versiones de Realtime (otros espectadores), de la respuesta de advance y de GET (resync).
// - Se detiene: al terminar la partida, con la pestaña oculta (pausa) y al desmontar (stop).
// - Varios espectadores de la misma partida: el servidor solo deja avanzar a uno por versión (409 al
//   resto). Para no chocar en cada versión, quien recibe la versión de otro espectador (Realtime o GET)
//   espera un poco más antes de pedir la siguiente (`followerDelayMs`); quien la ha avanzado con su
//   propio 200 sigue a su ritmo. Y ante `turn_in_progress` (otro tiene el turno reservado) no se insiste:
//   se espera la versión por Realtime (`turnGraceMs`) y, si no llega, se recupera con GET.
// - Partidas con jugador humano: en su turno (según el estado de la última versión conocida) NUNCA se pide
//   el avance de la IA; el controlador espera a que llegue una versión nueva (su acción confirmada con `act`,
//   Realtime u otra pestaña, o un GET) y, si el turno pasa a la IA, sigue solo. Si el servidor responde
//   `awaiting_human` (este navegador iba por detrás), se pone al día con GET en lugar de insistir.
// - Plazo de 60 s del turno humano (lo decide el servidor con la hora de PostgreSQL; ver `turnTimer.ts`): el
//   controlador solo lo muestra y, al vencer, pide `/advance` para que el SERVIDOR juegue por el humano (nunca
//   juega desde el navegador). El plazo llega con las respuestas (200 con `turnTimer`, 409 awaiting_human o
//   turn_expired). Si se desconoce (recarga, Realtime de otra pestaña…), un único `/advance` por versión lo
//   pregunta: sin vencer, el servidor responde con el plazo original sin cambiar nada. Lo que falta se calcula
//   como `deadline − serverTime` medido con el reloj monótono del navegador desde que llega la respuesta (nunca
//   con su hora). Con la pestaña oculta no se pide nada. Si el servidor dice «todavía no», se recalcula y se
//   espera (al menos `humanRetryGapMs` entre intentos). Tras `MAX_NOT_YET` respuestas así en una versión, o si el
//   servidor no da plazo (reloj SQL caído), el plazo se olvida (sin cuenta atrás: los controles vuelven a funcionar,
//   como decide el servidor cuando falla su reloj) y se vuelve a preguntar cada `humanSlowRetryMs` (15 s) mientras
//   la pestaña esté visible y haya red. Al volver a la pestaña, recuperar la red o reconectar Realtime, el ciclo
//   empieza de nuevo: primero se reconcilia la partida con GET y solo después se decide si pedir `/advance`.

import type { TurnLogEntry } from "@/components/hud/TurnLog";
import { describeEvent } from "@/lib/hud/events";
import { GameResponseSchema, type GameResponse } from "./api";
import { PLAYER_NAMES, SPECTATOR_NAMES, isHumanTurn } from "./match";
import type { HumanIntent } from "./humanAction";
import type { TurnTimer } from "./turnTimer";
import {
  initLive,
  interpretAdvance,
  interpretHumanAction,
  isCaughtUp,
  parseRealtimeRow,
  receive,
  retryAfterMs,
  retryDelay,
  takeDisplayStep,
  type DisplayStep,
  type HumanActionError,
  type LiveModel,
} from "./live";

export type RealtimeStatus = "SUBSCRIBED" | "TIMED_OUT" | "CLOSED" | "CHANNEL_ERROR";

export interface RealtimeHandlers {
  onRow: (row: unknown) => void;
  onStatus: (status: RealtimeStatus) => void;
}

export interface LiveDeps {
  fetch: typeof fetch;
  /** Se suscribe a los cambios de la fila; devuelve la función para cancelar la suscripción. */
  subscribe: (gameId: string, handlers: RealtimeHandlers) => () => void;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /**
   * Reloj monótono en ms (por defecto, `performance.now()`): solo mide el tiempo transcurrido desde que llegó el
   * plazo del servidor. Nunca se usa como hora.
   */
  now?: () => number;
}

export interface LiveOptions {
  /** Pausa entre una acción mostrada y la siguiente petición (ritmo de la partida). */
  pauseMs?: number;
  /** Espera tras un 409 turn_in_progress / lease_expired. */
  waitMs?: number;
  /** Tras un 409 version_conflict con Realtime conectado: margen para que llegue la versión antes de hacer GET. */
  realtimeGraceMs?: number;
  /**
   * Tras un 409 turn_in_progress con Realtime conectado: plazo máximo para que llegue por Realtime la versión
   * que está resolviendo otro espectador antes de recurrir al GET (sin repetir el POST mientras).
   * 0 recupera el comportamiento anterior (esperar `waitMs` y repetir el POST); solo para pruebas.
   */
  turnGraceMs?: number;
  /**
   * Retraso adicional (sobre `pauseMs`) antes de pedir un avance cuando la última versión la avanzó otro
   * espectador (llegó por Realtime o GET, no por un 200 propio). Si quien avanzaba desaparece, este espectador
   * avanza tras ese retraso y, con su propio 200, pasa a llevar el ritmo. 0: sin retraso (solo para pruebas).
   */
  followerDelayMs?: number;
  /** Turno humano: espera mínima entre dos `/advance` de la misma versión (sondeo o vencimiento). */
  humanRetryGapMs?: number;
  /** Turno humano sin plazo utilizable (reloj caído o «todavía no» agotados): espera entre sondeos. */
  humanSlowRetryMs?: number;
}

/**
 * Plazo de la fase del humano en la versión `version`: vence cuando `now()` (reloj de `LiveDeps.now`) llega a
 * `deadlineAt`. `expired`: ha llegado a cero y se ha pedido (o se va a pedir) al servidor que juegue por él.
 */
export interface TurnCountdown {
  version: number;
  deadlineAt: number;
  limitMs: number;
  expired: boolean;
}

/**
 * Respuestas «todavía no» a peticiones de vencimiento en una misma versión antes de dejar de fiarse del plazo: se
 * olvida (sin bloquear los controles) y se pasa al reintento lento.
 */
export const MAX_NOT_YET = 5;

export type Connection =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting" }
  /** Pestaña oculta: no se avanza. */
  | { kind: "paused" }
  | { kind: "retrying"; message: string; failures: number }
  | { kind: "finished" }
  | { kind: "error"; message: string };

export interface LiveView {
  /** Versión mostrada (el HUD la usa; el tablero la anima). */
  display: GameResponse;
  /** Versión más alta conocida. */
  latest: GameResponse;
  /**
   * Versión que el tablero ya ha terminado de dibujar (animación acabada). El chat solo muestra
   * mensajes de versiones ≤ esta, para no adelantar acontecimientos que aún no se han visto.
   */
  boardVersion: number;
  /** Paso pendiente de animar (cambia `seq` en cada uno); null si no hay nada que animar. */
  animation: { seq: number; step: DisplayStep } | null;
  connection: Connection;
  /** Versión de la última tirada mostrada (reinicia la animación del dado). */
  lastRollVersion: number;
  /** Eventos de las últimas versiones mostradas, del más reciente al más antiguo. */
  log: TurnLogEntry[];
  /**
   * Partida humana: todo lo recibido está mostrado, la partida sigue y le toca al humano. Mientras, el
   * controlador no pide avances; la interfaz puede ofrecer tirar o mover (con `act`).
   */
  awaitingHuman: boolean;
  /** Hay una acción humana enviada esperando respuesta. */
  acting: boolean;
  /** Plazo de la fase del humano en la última versión (si es su turno y se conoce); `null` si no. */
  turnTimer: TurnCountdown | null;
}

/** Resultado de `act`: la versión nueva, o por qué no se ha aplicado (la interfaz decide qué mostrar). */
export type HumanActResult =
  | { ok: true; version: number }
  | {
      ok: false;
      error: HumanActionError;
      message: string;
      reason?: string;
      retryAfterMs?: number;
      /** No se ha llegado a enviar: el plazo ya había llegado a cero en este navegador. */
      notSent?: true;
    };

/**
 * Entradas de «Últimas jugadas» que se conservan en el navegador (solo para mostrarlas; no cambia qué se
 * genera ni se guarda). Desde xl, el panel enseña las que quepan en su alto y deja el resto en su scroll;
 * por debajo, solo las 8 más recientes, como antes (ver `LOG_LIST` en `components/game/layout.ts`).
 */
export const LOG_SIZE = 60;

export class LiveGameController {
  private model: LiveModel;
  private view: LiveView;
  private listeners = new Set<() => void>();
  private stopped = true;
  private visible = true;
  private realtimeUp = false;
  private inFlight: AbortController | null = null;
  private timer: unknown = null;
  private failures = 0;
  private nextDelay: number | null = null;
  private seq = 0;
  private unsubscribe: (() => void) | null = null;
  /** Versión que se espera recibir por Realtime tras un 409 (mientras, no se piden avances). */
  private awaitingVersion: number | null = null;
  private graceTimer: unknown = null;
  /** Última versión que este espectador avanzó con un 200 propio (decide su ritmo: ver `followerDelayMs`). */
  private advancedVersion: number | null = null;
  /**
   * Versión en la que el servidor ha dicho `awaiting_human`. Hasta conocer una posterior no se vuelve a pedir el
   * avance aunque el estado local diga otra cosa (así un estado local incoherente nunca provoca un bucle de POST).
   */
  private serverHumanVersion: number | null = null;
  private readonly pauseMs: number;
  private readonly waitMs: number;
  private readonly realtimeGraceMs: number;
  private readonly turnGraceMs: number;
  private readonly followerDelayMs: number;
  private readonly humanRetryGapMs: number;
  private readonly humanSlowRetryMs: number;
  /** El navegador dice que hay red (eventos `online`/`offline`). Sin red no se pide nada en el turno humano. */
  private online = true;
  /** Reconciliación en curso tras volver a la pestaña, a la red o a Realtime: el turno humano espera al GET. */
  private reconciling = false;
  /** Reloj monótono (solo para medir lo que falta del plazo). */
  readonly now: () => number;
  /** Plazo conocido del turno humano (de la versión que indica). */
  private humanTimer: { version: number; deadlineAt: number; limitMs: number } | null = null;
  /** Versión cuyo plazo ha llegado a cero en este navegador (se ha pedido al servidor que juegue). */
  private expiredVersion: number | null = null;
  /**
   * Versión cuyo plazo no se puede usar (el servidor no lo da o sus «todavía no» se han agotado): sin cuenta atrás
   * ni controles bloqueados, y sondeos cada `humanSlowRetryMs` hasta recuperarlo.
   */
  private timerUnknownVersion: number | null = null;
  /** Peticiones de avance hechas en el turno humano de una versión: cuántas «todavía no» y la última. */
  private humanTries = { version: 0, notYet: 0, lastAt: Number.NEGATIVE_INFINITY };
  /** El `/advance` en vuelo es un sondeo del plazo (se puede cancelar si el jugador actúa). */
  private probing = false;

  constructor(
    initial: GameResponse,
    private readonly deps: LiveDeps,
    options: LiveOptions = {},
  ) {
    this.pauseMs = options.pauseMs ?? 450;
    this.waitMs = options.waitMs ?? 1000;
    this.realtimeGraceMs = options.realtimeGraceMs ?? 400;
    this.turnGraceMs = options.turnGraceMs ?? 5000;
    this.followerDelayMs = options.followerDelayMs ?? 1200;
    this.humanRetryGapMs = options.humanRetryGapMs ?? 1000;
    this.humanSlowRetryMs = options.humanSlowRetryMs ?? 15_000;
    this.now = deps.now ?? (() => performance.now());
    this.model = initLive(initial);
    this.view = {
      display: initial,
      latest: initial,
      boardVersion: initial.version,
      animation: null,
      connection: initial.status === "finished" ? { kind: "finished" } : { kind: "connecting" },
      lastRollVersion: initial.lastAction?.type === "roll" ? initial.version : 0,
      log: describeVersion(initial),
      awaitingHuman: false,
      acting: false,
      turnTimer: null,
    };
    this.view.awaitingHuman = this.isAwaitingHuman();
  }

  // ─── API para React (useSyncExternalStore) ────────────────────────────────

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.view;

  /** Empieza: suscripción a Realtime y bucle de avance (no hace nada si la partida ya terminó). */
  start() {
    if (!this.stopped || this.model.latest.status === "finished") return;
    this.stopped = false;
    this.unsubscribe = this.deps.subscribe(this.model.latest.id, {
      onRow: (row) => this.onRealtimeRow(row),
      onStatus: (status) => this.onRealtimeStatus(status),
    });
    this.schedule();
  }

  /** Detiene todo: cancela la petición en curso, los temporizadores y la suscripción. */
  stop() {
    this.stopped = true;
    this.inFlight?.abort();
    this.inFlight = null;
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
    this.clearAwaiting();
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Pestaña visible u oculta: con la pestaña oculta no se piden avances. */
  setVisible(visible: boolean) {
    if (this.visible === visible) return;
    this.visible = visible;
    if (this.stopped) return;
    if (!visible) {
      if (this.timer !== null) this.deps.clearTimeout(this.timer);
      this.timer = null;
      this.updateConnection();
      return;
    }
    this.updateConnection();
    this.recover(); // al volver, ponerse al día antes de seguir
  }

  /** El navegador ha recuperado la red: ponerse al día enseguida (sin esperar al reintento). */
  networkRestored() {
    this.online = true;
    if (this.stopped) return;
    this.recover();
  }

  /**
   * El navegador ha perdido la red (evento `offline`): en el turno humano no se pide nada hasta recuperarla. El
   * avance de la IA sigue como siempre (sus reintentos con espera creciente).
   */
  networkLost() {
    this.online = false;
    if (this.stopped || this.timer === null || !isHumanTurn(this.model.latest.state)) return;
    this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * Vuelta a la pestaña, a la red o a Realtime: el turno humano empieza de nuevo su ciclo (sin «todavía no» ni plazo
   * desconocido pendientes) y, antes de decidir si pedir `/advance`, se reconcilia la partida con GET.
   */
  private recover() {
    this.humanTries = { version: 0, notYet: 0, lastAt: Number.NEGATIVE_INFINITY };
    this.timerUnknownVersion = null;
    // Un reintento del turno humano ya programado (p. ej., el lento de 15 s) se sustituye por el ciclo nuevo.
    if (this.timer !== null && isHumanTurn(this.model.latest.state)) {
      this.deps.clearTimeout(this.timer);
      this.timer = null;
    }
    this.reconciling = true;
    void this.resync().finally(() => {
      this.reconciling = false;
      this.schedule();
    });
  }

  /** La vista ha terminado de animar el paso actual. */
  animationDone(seq: number) {
    if (this.view.animation?.seq !== seq) return;
    this.setView({ animation: null, boardVersion: this.view.display.version });
    this.advanceDisplay();
    this.schedule();
  }

  // ─── Entradas ─────────────────────────────────────────────────────────────

  private onRealtimeRow(row: unknown) {
    if (this.stopped) return;
    const game = parseRealtimeRow(row);
    if (game) this.accept(game);
  }

  private onRealtimeStatus(status: RealtimeStatus) {
    if (this.stopped) return;
    this.realtimeUp = status === "SUBSCRIBED";
    this.updateConnection();
    // (Re)suscrito: recuperar lo que se haya podido perder mientras no había suscripción.
    if (this.realtimeUp) this.recover();
  }

  private accept(game: GameResponse) {
    const before = this.model.latest.version;
    this.model = receive(this.model, game);
    if (this.model.latest.version > before) this.restartPacing();
    if (this.awaitingVersion !== null && this.model.latest.version >= this.awaitingVersion) this.clearAwaiting();
    this.setView({ latest: this.model.latest });
    this.advanceDisplay();
    this.schedule();
  }

  /** Muestra la siguiente versión pendiente (si no se está animando ya otra). */
  private advanceDisplay() {
    if (this.view.animation) return;
    const next = takeDisplayStep(this.model);
    if (!next) {
      // Fechas refrescadas de la versión mostrada (misma versión).
      if (this.view.display !== this.model.display) this.setView({ display: this.model.display });
      this.updateConnection();
      return;
    }
    this.model = next.model;
    const to = next.step.to;
    this.setView({
      display: to,
      animation: { seq: ++this.seq, step: next.step },
      lastRollVersion: to.lastAction?.type === "roll" ? to.version : this.view.lastRollVersion,
      log: next.step.kind === "animate" ? [...describeVersion(to), ...this.view.log].slice(0, LOG_SIZE) : describeVersion(to),
    });
    if (to.status === "finished" && isCaughtUp(this.model)) this.finish();
  }

  private finish() {
    this.updateConnection();
    // Fechas definitivas (finished_at) antes de soltar la suscripción.
    void this.resync().finally(() => this.stop());
  }

  // ─── Bucle de avance ──────────────────────────────────────────────────────

  private canAdvance() {
    return (
      !this.stopped &&
      this.visible &&
      this.inFlight === null &&
      this.view.animation === null &&
      this.awaitingVersion === null &&
      isCaughtUp(this.model) &&
      this.model.latest.status === "playing" &&
      // Nunca se pide el avance de la IA en el turno del humano (según el estado local o según el servidor).
      !isHumanTurn(this.model.latest.state) &&
      !(this.serverHumanVersion !== null && this.model.latest.version <= this.serverHumanVersion) &&
      this.view.connection.kind !== "error"
    );
  }

  /** Partida humana esperando al humano: todo mostrado, sin animación ni versión esperada, y le toca a él. */
  private isAwaitingHuman() {
    return (
      this.view.animation === null &&
      this.awaitingVersion === null &&
      isCaughtUp(this.model) &&
      this.model.latest.status === "playing" &&
      isHumanTurn(this.model.latest.state)
    );
  }

  // ─── Plazo del turno humano ───────────────────────────────────────────────

  /** Se puede preguntar al servidor por el turno humano (sondeo del plazo o vencimiento). */
  private canTimeHuman() {
    const latest = this.model.latest;
    return (
      !this.stopped &&
      this.visible &&
      this.online &&
      !this.reconciling &&
      this.inFlight === null &&
      !this.view.acting &&
      this.view.animation === null &&
      this.awaitingVersion === null &&
      isCaughtUp(this.model) &&
      latest.status === "playing" &&
      isHumanTurn(latest.state) &&
      this.view.connection.kind !== "error"
    );
  }

  /** Espera hasta la próxima petición del turno humano: el vencimiento, el sondeo (ya) o un reintento. */
  private humanDelay(): number {
    const version = this.model.latest.version;
    const now = this.now();
    const sameVersion = this.humanTries.version === version;
    const gap = sameVersion ? Math.max(0, this.humanTries.lastAt + this.humanRetryGapMs - now) : 0;
    // Sin plazo utilizable: un sondeo cada `humanSlowRetryMs` desde la última petición (nunca abandona el turno).
    const slow = this.timerUnknownVersion === version && sameVersion ? Math.max(0, this.humanTries.lastAt + this.humanSlowRetryMs - now) : 0;
    const retry = this.nextDelay ?? 0;
    this.nextDelay = null;
    const timer = this.humanTimer?.version === version ? this.humanTimer : null;
    const remaining = timer ? Math.max(0, timer.deadlineAt - now) : 0;
    return Math.max(gap, slow, retry, remaining);
  }

  private scheduleHuman() {
    if (this.timer !== null || !this.canTimeHuman()) return;
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      if (!this.canTimeHuman()) return;
      const version = this.model.latest.version;
      const timer = this.humanTimer?.version === version ? this.humanTimer : null;
      if (timer && this.now() < timer.deadlineAt) {
        this.scheduleHuman(); // aún no (p. ej., el plazo cambió): volver a calcular
        return;
      }
      if (timer) this.markExpired(version);
      void this.requestAdvance(timer === null);
    }, this.humanDelay());
  }

  /** Ha llegado a cero en este navegador: la interfaz desactiva los controles y avisa. */
  private markExpired(version: number) {
    if (this.expiredVersion === version) return;
    this.expiredVersion = version;
    this.setView({});
  }

  /** Guarda el plazo que da el servidor para `version`: lo que falta, medido desde ahora. */
  private setHumanTimer(version: number, timer: TurnTimer | undefined) {
    if (!timer) return;
    const remaining = Date.parse(timer.deadline) - Date.parse(timer.serverTime);
    if (!Number.isFinite(remaining)) return;
    this.humanTimer = { version, deadlineAt: this.now() + remaining, limitMs: timer.limitMs };
    // Un plazo nuevo (o el servidor dice que aún no ha vencido): deja de estar agotado.
    if (this.expiredVersion === version && remaining > 0) this.expiredVersion = null;
    if (this.timerUnknownVersion === version) this.timerUnknownVersion = null;
  }

  /**
   * Plazo sin usar para `version` (el servidor no lo da o sus «todavía no» se han agotado): se olvida el que hubiera
   * (no se muestra uno vencido ni se bloquean los controles) y se pasa al sondeo lento.
   */
  private forgetHumanTimer(version: number) {
    this.timerUnknownVersion = version;
    if (this.humanTimer?.version === version) this.humanTimer = null;
    if (this.expiredVersion === version) this.expiredVersion = null;
  }

  /** Plazo visible: el de la última versión, si es el turno del humano y la partida sigue. */
  private currentCountdown(): TurnCountdown | null {
    const latest = this.model.latest;
    const timer = this.humanTimer;
    if (!timer || timer.version !== latest.version || latest.status !== "playing" || !isHumanTurn(latest.state)) return null;
    return { ...timer, expired: this.expiredVersion === timer.version };
  }

  private schedule() {
    // `awaitingHuman` también depende de la espera de una versión (`awaitingVersion`), que cambia sin `setView`.
    if (this.view.awaitingHuman !== this.isAwaitingHuman()) this.setView({});
    if (this.timer !== null) return;
    if (!this.canAdvance()) {
      this.scheduleHuman();
      return;
    }
    // Quien avanzó la última versión sigue a su ritmo; quien la recibió de otro espectador cede la vez.
    const pace = this.advancedVersion === this.model.latest.version ? this.pauseMs : this.pauseMs + this.followerDelayMs;
    const delay = this.nextDelay ?? pace;
    this.nextDelay = null;
    this.timer = this.deps.setTimeout(() => {
      this.timer = null;
      if (this.canAdvance()) void this.requestAdvance();
    }, delay);
  }

  /**
   * Ha llegado una versión nueva: el avance programado (si lo hay) se calculó para la anterior y ya no vale.
   * Se cancela para que la próxima programación cuente desde esta versión (al terminar su animación). Una
   * espera por fallos (red, 429 con Retry-After…) se conserva: la cancela `connectionRecovered`.
   */
  private restartPacing() {
    if (this.timer === null || this.failures > 0) return;
    this.deps.clearTimeout(this.timer);
    this.timer = null;
  }

  /** `probe`: en el turno humano, solo para conocer el plazo (el jugador puede cancelarlo al actuar). */
  private async requestAdvance(probe = false) {
    const current = this.model.latest;
    const controller = new AbortController();
    this.inFlight = controller;
    this.probing = probe;
    if (isHumanTurn(current.state)) {
      if (this.humanTries.version !== current.version) this.humanTries = { version: current.version, notYet: 0, lastAt: 0 };
      this.humanTries.lastAt = this.now();
    }
    let outcome;
    let turnInProgress = false;
    try {
      const response = await this.deps.fetch(`/api/games/${current.id}/advance`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: current.version }),
        cache: "no-store",
        signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => null);
      outcome = interpretAdvance(response.status, body, current, response.headers.get("Retry-After"));
      turnInProgress = response.status === 409 && (body as { error?: { code?: unknown } } | null)?.error?.code === "turn_in_progress";
    } catch {
      if (controller.signal.aborted) return; // stop(): no tocar nada
      outcome = { kind: "retry" as const, message: "Sin conexión con el servidor." };
    } finally {
      if (this.inFlight === controller) {
        this.inFlight = null;
        this.probing = false;
      }
    }
    if (this.stopped) return;

    switch (outcome.kind) {
      case "update":
        this.failures = 0;
        // Antes de aceptar: si Realtime ya la había entregado, sigue siendo una versión avanzada por este espectador.
        this.advancedVersion = outcome.game.version;
        this.setHumanTimer(outcome.game.version, outcome.turnTimer);
        this.accept(outcome.game);
        break;
      case "resync": {
        this.failures = 0;
        const target = outcome.currentVersion;
        if (target !== undefined && this.model.latest.version >= target) break; // Realtime ya la entregó
        if (target !== undefined && this.realtimeUp) {
          // Otro espectador acaba de avanzar: su versión suele llegar por Realtime en unos cientos
          // de ms. Se espera ese margen antes de recurrir al GET (evita un GET por versión).
          this.awaitVersion(target, this.realtimeGraceMs);
        } else {
          await this.resync();
        }
        break;
      }
      case "wait":
        this.failures = 0;
        if (turnInProgress && this.realtimeUp && this.turnGraceMs > 0) {
          // Otro espectador tiene el turno reservado: su versión llegará por Realtime al confirmarla.
          // Mientras, no se repite el POST; si no llega en el plazo, GET (y, si sigue igual, nuevo intento).
          this.awaitVersion(current.version + 1, this.turnGraceMs);
        } else {
          this.nextDelay = this.waitMs;
        }
        break;
      case "awaiting_human": {
        // El servidor dice que le toca al humano. Si el estado conocido ya lo dice, no hay nada que hacer:
        // `canAdvance` no volverá a pedir avances hasta que cambie el turno. Si no (este navegador va por
        // detrás o su estado no coincide), ponerse al día con GET en lugar de insistir con el POST.
        this.failures = 0;
        const target = outcome.currentVersion ?? current.version;
        this.serverHumanVersion = Math.max(this.serverHumanVersion ?? 0, target);
        // Todavía no ha vencido: el plazo según el servidor (el original: recargar u otra pestaña no lo reinician).
        // Solo cuentan las peticiones de vencimiento: un sondeo con plazo es justo como se recupera el reloj.
        if (outcome.turnTimer) {
          const tries = this.humanTries.version === target ? this.humanTries : null;
          if (tries && !probe) tries.notYet++;
          if (tries && tries.notYet >= MAX_NOT_YET) this.forgetHumanTimer(target); // demasiados «todavía no»
          else this.setHumanTimer(target, outcome.turnTimer);
        } else if (target === current.version) {
          this.forgetHumanTimer(target); // el servidor no conoce el plazo (reloj SQL caído): fail-open y sondeo lento
        }
        this.setView({}); // el plazo (o su ausencia) se ve enseguida
        const known = isHumanTurn(this.model.latest.state) && this.model.latest.version >= target;
        // La versión del servidor manda: con la misma versión, su estado sustituye al local (no debería diferir).
        if (!known) await this.resync({ replaceSameVersion: true });
        break;
      }
      case "retry":
        this.failures++;
        this.nextDelay = outcome.delayMs ?? retryDelay(this.failures);
        this.setView({ connection: { kind: "retrying", message: outcome.message, failures: this.failures } });
        break;
      case "fatal":
        this.setView({ connection: { kind: "error", message: outcome.message } });
        this.stop();
        return;
    }
    if (outcome.kind !== "retry") this.updateConnection();
    this.schedule();
  }

  /**
   * Envía una acción del jugador humano (tirar o mover) a POST /api/games/[id]/actions con la última versión
   * conocida. Solo si le toca al humano y todo lo recibido está mostrado (`awaitingHuman`), sin otra petición
   * en curso (comparte `inFlight` con el avance: nunca hay dos a la vez). El asiento viaja en la cookie.
   * - 200: la versión nueva entra por el mismo camino que un avance (`accept`: animación, registro, chat) y,
   *   si después le toca a la IA, el bucle de avance sigue solo; si vuelve a tocarle al humano, se detiene.
   * - Rechazos que pueden dejar este navegador desfasado (409, 5xx, red: la acción pudo guardarse aunque se
   *   perdiera la respuesta) → GET para ponerse al día. Nunca se reintenta la acción automáticamente.
   */
  async act(intent: HumanIntent): Promise<HumanActResult> {
    if (this.stopped) return { ok: false, error: "stopped", message: "La partida no está activa." };
    // El plazo ya llegó a cero aquí: el servidor está jugando por el humano (o lo hará); no se envía.
    if (this.expiredVersion === this.model.latest.version && isHumanTurn(this.model.latest.state)) {
      return { ok: false, error: "turn_expired", message: "Se acabó el tiempo: el sistema juega por ti.", notSent: true };
    }
    // Un sondeo del plazo en vuelo no debe impedir jugar: se cancela (el servidor decide igualmente).
    if (this.inFlight !== null && this.probing) {
      this.inFlight.abort();
      this.inFlight = null;
      this.probing = false;
    }
    if (this.inFlight !== null || this.view.acting || this.view.animation !== null || this.awaitingVersion !== null || !isCaughtUp(this.model)) {
      return { ok: false, error: "busy", message: "Espera a que termine la jugada en curso." };
    }
    if (this.model.latest.status !== "playing") return { ok: false, error: "finished", message: "La partida ha terminado." };
    if (!isHumanTurn(this.model.latest.state)) return { ok: false, error: "not_your_turn", message: "No es tu turno." };

    const current = this.model.latest;
    const controller = new AbortController();
    this.inFlight = controller;
    this.setView({ acting: true });
    let outcome;
    try {
      const response = await this.deps.fetch(`/api/games/${current.id}/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedVersion: current.version, action: intent }),
        cache: "no-store",
        signal: controller.signal,
      });
      const body: unknown = await response.json().catch(() => null);
      outcome = interpretHumanAction(response.status, body, current, response.headers.get("Retry-After"));
    } catch {
      outcome = controller.signal.aborted
        ? null
        : ({ kind: "rejected", error: "network", message: "Sin conexión con el servidor.", resync: true } as const);
    } finally {
      if (this.inFlight === controller) this.inFlight = null;
    }
    if (this.stopped || outcome === null) return { ok: false, error: "stopped", message: "La partida no está activa." };
    this.setView({ acting: false });

    if (outcome.kind === "update") {
      this.failures = 0;
      // Como un 200 propio de /advance: este navegador lleva el ritmo de la siguiente versión.
      this.advancedVersion = outcome.game.version;
      this.setHumanTimer(outcome.game.version, outcome.turnTimer);
      this.accept(outcome.game);
      return { ok: true, version: outcome.game.version };
    }
    // Tarde: el servidor ya ha jugado por el humano (versión nueva); su plazo, si le sigue tocando.
    if (outcome.error === "turn_expired" && outcome.currentVersion !== undefined) {
      this.setHumanTimer(outcome.currentVersion, outcome.turnTimer);
    }
    if (outcome.error === "stopped") {
      // 404: la partida ya no existe (como en /advance).
      this.setView({ connection: { kind: "error", message: outcome.message } });
      this.stop();
    } else if (outcome.resync) {
      await this.resync();
    } else {
      this.updateConnection();
      this.schedule();
    }
    const { error, message, reason, retryAfterMs } = outcome;
    return { ok: false, error, message, ...(reason ? { reason } : {}), ...(retryAfterMs ? { retryAfterMs } : {}) };
  }

  /** Pide la última versión con GET (tras conflictos, reconexiones o al volver a la pestaña). */
  private async resync({ replaceSameVersion = false }: { replaceSameVersion?: boolean } = {}) {
    if (this.stopped) return;
    try {
      const response = await this.deps.fetch(`/api/games/${this.model.latest.id}`, { cache: "no-store" });
      if (this.stopped) return;
      if (response.status === 404) {
        this.setView({ connection: { kind: "error", message: "La partida ya no existe." } });
        this.stop();
        return;
      }
      const parsed = GameResponseSchema.safeParse(await response.json().catch(() => null));
      if (response.ok && parsed.success) {
        this.connectionRecovered();
        if (replaceSameVersion) this.replaceSameVersion(parsed.data);
        this.accept(parsed.data);
      } else {
        this.failures++;
        // 429: esperar lo que indique el servidor.
        this.nextDelay = (response.status === 429 && retryAfterMs(response.headers.get("Retry-After"))) || retryDelay(this.failures);
      }
    } catch {
      if (!this.stopped) this.nextDelay = retryDelay(++this.failures);
    }
    this.schedule();
  }

  /**
   * Sustituye el estado de la versión actual por el del servidor (misma versión, contenido distinto: solo tras un
   * `awaiting_human` que el estado local no explica). Solo si todo está mostrado, sin animación: se ve sin animar.
   */
  private replaceSameVersion(game: GameResponse) {
    if (game.id !== this.model.latest.id || game.version !== this.model.latest.version) return;
    if (this.view.animation !== null || !isCaughtUp(this.model)) return;
    this.model = { latest: game, display: game, queue: [] };
    this.setView({ display: game, latest: game });
  }

  /**
   * Deja de pedir avances hasta recibir `version` (por Realtime u otra vía). Si no llega en `ms`, GET.
   * Una sola espera a la vez: sustituye a la anterior, y `stop()` la cancela.
   */
  private awaitVersion(version: number, ms: number) {
    this.clearAwaiting();
    this.awaitingVersion = version;
    this.graceTimer = this.deps.setTimeout(() => {
      this.graceTimer = null;
      if (this.stopped || this.awaitingVersion === null) return;
      this.awaitingVersion = null;
      if (this.model.latest.version < version) void this.resync();
      else this.schedule();
    }, ms);
  }

  private clearAwaiting() {
    this.awaitingVersion = null;
    if (this.graceTimer !== null) this.deps.clearTimeout(this.graceTimer);
    this.graceTimer = null;
  }

  /**
   * El servidor vuelve a responder: se anula la espera creciente pendiente para avanzar enseguida
   * (sin esto, tras un corte se esperaba hasta 15 s aunque la red ya hubiera vuelto).
   */
  private connectionRecovered() {
    if (this.failures === 0) return;
    this.failures = 0;
    this.nextDelay = null;
    if (this.timer !== null) this.deps.clearTimeout(this.timer);
    this.timer = null;
    this.setView({ connection: this.realtimeUp ? { kind: "live" } : { kind: "reconnecting" } });
  }

  // ─── Estado de la vista ───────────────────────────────────────────────────

  private updateConnection() {
    const finished = this.model.display.status === "finished" && isCaughtUp(this.model);
    const current = this.view.connection;
    let connection: Connection;
    if (current.kind === "error") return;
    else if (finished) connection = { kind: "finished" };
    else if (!this.visible) connection = { kind: "paused" };
    else if (current.kind === "retrying" && this.failures > 0) return;
    else if (this.realtimeUp) connection = { kind: "live" };
    else connection = this.view.connection.kind === "connecting" ? { kind: "connecting" } : { kind: "reconnecting" };
    if (connection.kind !== current.kind) this.setView({ connection });
  }

  private setView(patch: Partial<LiveView>) {
    this.view = { ...this.view, ...patch };
    this.view.awaitingHuman = this.isAwaitingHuman();
    this.view.turnTimer = this.currentCountdown();
    for (const listener of this.listeners) listener();
  }
}

/**
 * Eventos de una versión como entradas del registro (más reciente primero). `text`, para cualquiera (el jugador
 * humano, como «Jugador»); `youText`, el mismo evento contado a quien juega («Has sacado un 3»), solo si es
 * distinto. En las partidas entre personajes, como siempre (sin `youText`).
 */
function describeVersion(game: GameResponse): TurnLogEntry[] {
  return game.lastEvents
    .map((event) => ({ text: describeEvent(event, SPECTATOR_NAMES, { you: null }), youText: describeEvent(event, PLAYER_NAMES) }))
    .filter((entry): entry is { text: string; youText: string } => entry.text !== null && entry.youText !== null)
    .reverse()
    .map(({ text, youText }, i) => ({ id: game.version * 100 + i, text, ...(youText !== text ? { youText } : {}) }));
}
