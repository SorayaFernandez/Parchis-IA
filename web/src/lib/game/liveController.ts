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

import type { TurnLogEntry } from "@/components/hud/TurnLog";
import { describeEvent } from "@/lib/hud/events";
import { GameResponseSchema, type GameResponse } from "./api";
import { PLAYER_NAMES, SPECTATOR_NAMES, isHumanTurn } from "./match";
import type { HumanIntent } from "./humanAction";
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
}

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
}

/** Resultado de `act`: la versión nueva, o por qué no se ha aplicado (la interfaz decide qué mostrar). */
export type HumanActResult =
  | { ok: true; version: number }
  | { ok: false; error: HumanActionError; message: string; reason?: string; retryAfterMs?: number };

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
    void this.resync(); // al volver, ponerse al día antes de seguir
  }

  /** El navegador ha recuperado la red: ponerse al día enseguida (sin esperar al reintento). */
  networkRestored() {
    if (!this.stopped) void this.resync();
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
    if (this.realtimeUp) void this.resync();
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

  private schedule() {
    // `awaitingHuman` también depende de la espera de una versión (`awaitingVersion`), que cambia sin `setView`.
    if (this.view.awaitingHuman !== this.isAwaitingHuman()) this.setView({});
    if (this.timer !== null || !this.canAdvance()) return;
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

  private async requestAdvance() {
    const current = this.model.latest;
    const controller = new AbortController();
    this.inFlight = controller;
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
      if (this.inFlight === controller) this.inFlight = null;
    }
    if (this.stopped) return;

    switch (outcome.kind) {
      case "update":
        this.failures = 0;
        // Antes de aceptar: si Realtime ya la había entregado, sigue siendo una versión avanzada por este espectador.
        this.advancedVersion = outcome.game.version;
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
      this.accept(outcome.game);
      return { ok: true, version: outcome.game.version };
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
