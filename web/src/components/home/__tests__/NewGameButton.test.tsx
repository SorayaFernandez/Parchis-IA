import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// El botón usa el router de la app; fuera de Next se simula.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }) }));
// La portada lee en el servidor si el modo «tú contra tres» está configurado (seat.ts es `server-only`).
vi.mock("server-only", () => ({}));

const { NewGameButton, NewGameButtonView } = await import("../NewGameButton");
const { default: Home } = await import("@/app/page");

const noop = () => {};

describe("NewGameButtonView", () => {
  it("en reposo: botón «Nueva partida» activo y sin error", () => {
    const html = renderToStaticMarkup(<NewGameButtonView state={{ kind: "idle" }} onCreate={noop} />);
    expect(html).toMatch(/<button[^>]*>Nueva partida<\/button>/);
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
    expect(html).not.toContain('role="alert"');
  });

  it("creando: botón desactivado (sin dobles clics), texto de carga y estado anunciado", () => {
    const html = renderToStaticMarkup(<NewGameButtonView state={{ kind: "creating" }} onCreate={noop} />);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Creando partida…<\/button>/);
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Preparando el tablero y los cuatro personajes…");
  });

  it("con error: mensaje comprensible en una alerta y botón «Reintentar» activo", () => {
    const html = renderToStaticMarkup(
      <NewGameButtonView state={{ kind: "error", message: "No hay conexión con el servidor." }} onCreate={noop} />,
    );
    expect(html).toMatch(/<p role="alert"[^>]*>No hay conexión con el servidor\.<\/p>/);
    expect(html).toMatch(/<button[^>]*>Reintentar<\/button>/);
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
  });
});

describe("portada", () => {
  it("muestra «Nueva partida» y mantiene el acceso al tablero de demostración", async () => {
    const html = renderToStaticMarkup(await Home());
    expect(html).toMatch(/<button[^>]*>Nueva partida<\/button>/);
    expect(html).toContain('href="/tablero"');
    expect(html).toContain("Ver una partida de demostración");
    // Sin registro ni login (el «Sin registro» informa de que no hace falta). Los únicos campos son los cuatro
    // colores para jugar contra la IA: ni nombres, ni correos, ni contraseñas.
    expect(html).not.toMatch(/iniciar sesión|registrarse|login|password|contraseña/i);
    const inputs = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
    expect(inputs).toHaveLength(4);
    for (const input of inputs) expect(input).toContain('type="radio"');
  });

  it("presenta un juego terminado: sin «En construcción», con los cuatro personajes y solo enlaces que funcionan", async () => {
    const html = renderToStaticMarkup(await Home());
    expect(html).not.toMatch(/en construcción|próximamente|beta/i);
    for (const name of ["Brava", "Don Ernesto", "Abuela Pilar", "Chispa"]) expect(html).toContain(name);
    for (const tagline of ["Agresiva y competitiva", "Estratega y calculador", "Prudente y entrañable", "Imprevisible y divertido"]) expect(html).toContain(tagline);
    expect(html).toContain("Ellos juegan. Tú miras.");
    // Las llamadas a la acción, solo arriba: la partida real (botón) y la demostración (/tablero). La sección final
    // conserva su título y su párrafo, sin botones.
    expect(html.match(/<button[^>]*>Nueva partida<\/button>/g)).toHaveLength(1);
    expect(html.match(/Ver una partida de demostración/g)).toHaveLength(1);
    expect(html).toContain("¿Quién ganará esta vez?");
    expect(html).toContain("Cada partida es distinta: el dado, las decisiones y los comentarios cambian.");
    const closing = html.slice(html.indexOf("¿Quién ganará esta vez?"));
    expect(closing).not.toMatch(/<button|<a /);
    const hrefs = [...html.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    // La demostración y el atajo a «Juega tú contra tres» (#jugar, en la misma página).
    expect(new Set(hrefs)).toEqual(new Set(["/tablero", "#jugar"]));
    expect(html).toContain('id="jugar"');
    // El tablero real con fichas de una partida a mitad de juego.
    expect(html).toContain('aria-label="Tablero de Parchís"');
    expect(html.match(/<title>Ficha /g)).toHaveLength(16);
  });

  it("textos de «Juega tú contra tres»: toda la frase «También puedes jugar tú contra tres de ellos» es el enlace y el párrafo nuevo", async () => {
    const html = renderToStaticMarkup(await Home());
    expect(html).toMatch(/<p [^>]*><a [^>]*href="#jugar"[^>]*>También puedes jugar tú contra tres de ellos<\/a><\/p>/);
    expect(html.match(/href="#jugar"/g)).toHaveLength(1);
    expect(html).not.toContain("O juega tú contra tres de ellos");
    expect(html).toContain("Elige un color: tú juegas con esas fichas. Sin registro: la partida es solo tuya en este navegador.");
    expect(html).not.toContain("se queda mirando");
  });

  it("NewGameButton se puede renderizar en el servidor (estado inicial)", () => {
    expect(renderToStaticMarkup(<NewGameButton />)).toContain("Nueva partida");
  });
});

describe("portada: comentario de ejemplo de Abuela Pilar", () => {
  it("muestra «Ay, Chispa, me has comido la ficha.» y no la frase antigua", async () => {
    const html = renderToStaticMarkup(await Home());
    expect(html).toContain("Ay, Chispa, me has comido la ficha.");
    expect(html).not.toContain("No hay mal que por bien no venga");
  });
});

describe("portada: las dos burbujas del chat", () => {
  it("son Abuela Pilar y Brava, en ese orden, con sus frases; Chispa ya no aparece", async () => {
    const html = renderToStaticMarkup(await Home());
    // Cada burbuja: <p …><span …>Nombre</span>Texto</p> (el nombre en su color).
    const bubbles = [...html.matchAll(/<p class="rounded-2xl[^"]*"[^>]*><span class="block text-xs font-semibold"[^>]*>([^<]+)<\/span>([^<]+)<\/p>/g)].map((m) => [m[1], m[2]]);
    expect(bubbles).toEqual([
      ["Abuela Pilar", "Ay, Chispa, me has comido la ficha."],
      ["Brava", "¡Una dentro! Las demás van detrás."],
    ]);
    expect(html).not.toContain("Ya queda menos");
    expect(html).not.toContain("No hay mal que por bien no venga");
    expect(html).not.toContain("¡Otra en la meta! Esto marcha bien.");
  });
});

describe("portada: textos", () => {
  it("quedan exactamente como se pidió", async () => {
    const html = renderToStaticMarkup(await Home());
    const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    // «Parchís» en la marca y el título; ya no «Parchís IA» ni el enlace «Demostración» de la cabecera.
    expect(text).not.toContain("Parchís IA");
    expect(html.match(/>Parchís</g)?.length).toBeGreaterThanOrEqual(2);
    // El pie firma la autora, con el mismo estilo de siempre.
    expect(html).toMatch(/<footer class="border-t border-white\/10 py-6 text-center text-sm text-slate-500">Creado por Soraya Fernández Ramírez<\/footer>/);
    expect(html).not.toMatch(/<footer[^>]*>Parchís<\/footer>/);
    expect(text).not.toMatch(/\bDemostración\b/);
    expect(text).toContain("hablan por el chat");
    expect(text).not.toContain("se pican en el chat");
    expect(text).toContain("Tiran, deciden cada jugada y se comen fichas, siguiendo las reglas del parchís.");
    expect(text).not.toContain("con las reglas del parchís");
    expect(text).not.toContain("No son simples avatares");
    // La demostración sigue accesible desde las llamadas a la acción.
    expect(text).toContain("Ver una partida de demostración");
  });
});
