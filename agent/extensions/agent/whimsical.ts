/**
 * whimsical — frases enquanto o modelo pensa.
 *
 * Publica a frase no barramento `pi.events` (`garime:frase`), que a linha de
 * progresso da Agent TUI mostra enquanto nenhuma ferramenta está rodando, e
 * também no indicador nativo (`setWorkingMessage`) para hosts sem a Agent TUI.
 *
 * Troca a cada turno do modelo e, num turno longo, a cada ROTACAO_MS. O relógio
 * é `unref` e morre no fim do agente: não segura o processo nem vaza no reload.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const messages = [
  "Schlepping...",
  "Combobulating...",
  "Channelling...",
  "Vibing...",
  "Concocting...",
  "Spelunking...",
  "Transmuting...",
  "Imagining...",
  "Pontificating...",
  "Whirring...",
  "Cogitating...",
  "Honking...",
  "Flibbertigibbeting...",
  "Noodling...",
  "Percolating...",
  "Ruminating...",
  "Simmering...",
  "Marinating...",
  "Fermenting...",
  "Hatching...",
  "Brewing...",
  "Steeping...",
  "Contemplating...",
  "Musing...",
  "Pondering...",
  "Mulling...",
  "Daydreaming...",
  "Woolgathering...",
  "Tinkering...",
  "Finagling...",
  "Wrangling...",
  "Shimmying...",
  "Galumphing...",
  "Perambulating...",
  "Moseying...",
  "Kerfuffling...",
  "Discombobulating...",
  "Recombobulating...",
  "Unbefuddling...",
  "Defenestrating...",
  "Flummoxing...",
  "Yodeling...",
  "Zigzagging...",
  "Ricocheting...",
  "Somersaulting...",
  "Pirouetting...",
  "Schmoozing...",
  "Skedaddling...",
  "Sashaying...",
  "Swashbuckling...",
  "Oscillating...",
  "Effervescing...",
  "Fizzing...",
  "Bubbling...",
  "Mesmerizing...",
  "Bedazzling...",
  "Scintillating...",
  "Synthesizing...",
  "Sleuthing...",
  "Rummaging...",
  "Fossicking...",
  "Foraging...",
  "Grooving...",
  "Jamming...",
  "Improvising...",
  "Freestyling...",
  "Frolicking...",
  "Blorping...",
  "Snurfling...",
  "Wibbling...",
  "Squonking...",
  "Burbling...",
  "Whooshing...",
  "Kerplunking...",
  "Doodling...",
  "Squiggling...",
  "Shimmering...",
  "Humming...",
  "Caffeinating...",
  "Consulting the void...",
  "Asking the electrons...",
  "Bribing the compiler...",
  "Negotiating with entropy...",
  "Whispering to the bits...",
  "Tickling the stack...",
  "Appeasing the garbage collector...",
  "Summoning semicolons...",
  "Herding pointers...",
  "Untangling spaghetti...",
  "Consulting ancient scrolls...",
  "Reading tea leaves...",
  "Shaking the magic 8-ball...",
  "Sacrificing to the demo gods...",
  "Warming up the hamsters...",
  "Spinning up the squirrels...",
  "Having a little think...",
  "Squinting at the problem...",
  "Staring into the abyss...",
  "Abyss staring back...",
  "Communing with the machine spirit...",
  "Performing arcane rituals...",
  "Invoking elder functions...",
  "Consulting the oracle...",
  "Scrying the codebase...",
  "Dowsing for bugs...",
  "Reticulating splines...",
  "Reversing the polarity...",
  "Calibrating the flux capacitor...",
  "Politely asking the CPU...",
  "Sweet-talking the API...",
  "Having words with the cache...",
  "Pleading with the logs...",
  "Making offerings to the CI...",
  "Consulting the rubber duck...",
  "Cross-examining the debugger...",
  "Petitioning the kernel...",
  "Giving the code a pep talk...",
  "Dusting off the neurons...",
  "Winding up the clockwork...",
  "Watering the logic tree...",
  "Herding cats in memory...",
  "Dancing with dependencies...",
  "Tangoing with type errors...",
  "Asking the hamsters to run faster...",
  "Convincing the pixels to cooperate...",
  "Negotiating with cosmic rays...",
  "Hexing the hexadecimals...",
  "Exorcising the exceptions...",
  "Redeeming the recursion...",
  "Untying the type knots...",
  "Unraveling the regex...",
  "Excavating ancient APIs...",
  "Camping in the codebase...",
  "Roasting the race conditions...",
  "Curing the code smells...",
  "Drizzling debug sauce...",
  "Whisking the widgets...",
  "Proofing the promises...",
  "Baking at 350 kilobytes...",
  "Cherry-picking the commits...",
];

const FRASE_EVENTO = "garime:frase";
const ROTACAO_MS = 12_000;
const REGISTRO = Symbol.for("garime.whimsical.relogio");

// Draw without replacement. Avoid a repeat at the seam between decks, too.
const deck: string[] = [];
export function pickRandom(previous?: string): string {
  if (!deck.length) {
    deck.push(...messages);
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    const last = deck.length - 1;
    if (deck[last] === previous) [deck[0], deck[last]] = [deck[last], deck[0]];
  }
  return deck.pop()!;
}

export default function (pi: ExtensionAPI) {
  const global = globalThis as Record<symbol, ReturnType<typeof setInterval> | undefined>;
  // reload: o relógio da instância anterior não pode continuar publicando.
  clearInterval(global[REGISTRO]);
  global[REGISTRO] = undefined;
  let atual: string | undefined;

  function publicar(ctx: { ui?: { setWorkingMessage?: (m?: string) => void } }): void {
    atual = pickRandom(atual);
    ctx.ui?.setWorkingMessage?.(atual);
    pi.events?.emit?.(FRASE_EVENTO, { texto: atual });
  }

  function parar(ctx?: { ui?: { setWorkingMessage?: (m?: string) => void } }): void {
    clearInterval(global[REGISTRO]);
    global[REGISTRO] = undefined;
    ctx?.ui?.setWorkingMessage?.();
  }

  pi.on("agent_start", async (_event, ctx) => {
    parar();
    publicar(ctx);
    const relogio = setInterval(() => publicar(ctx), ROTACAO_MS);
    relogio.unref?.();
    global[REGISTRO] = relogio;
  });

  pi.on("turn_start", async (_event, ctx) => {
    publicar(ctx);
  });

  pi.on("agent_end", async (_event, ctx) => parar(ctx));
  pi.on("session_shutdown", async () => parar());
}
