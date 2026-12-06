// Onde a outra sessão está: nesta máquina (qualquer harness, pelo mm local) ou
// em outra máquina/outro sócio (pelo hub). Quem responde isso é o servidor, em
// `same_device` de `who`; aqui só mora a frase que o agente lê.

/** `local` = esta máquina (Pi, Claude Code, Codex…), alcançável por megamind_local. `remote` = outra máquina ou outro sócio. */
export type Locality = "local" | "remote";

/** `same_device` do `who`. */
export function localityOf(session: { same_device?: boolean } | undefined): Locality {
  return session?.same_device ? "local" : "remote";
}

/** Como falar com a outra sessão, em uma frase, conforme onde ela está. */
export function coordinateHint(session_id: string, place: Locality, harness?: string): string {
  if (place === "local") return `It is on this same machine${harness ? ` (${harness})` : ""}. Use megamind_local {action: "send", to: "${session_id}"} (through the local mm) or megamind_send {to: "${session_id}"}.`;
  return `Use megamind_send {to: "${session_id}"}.`;
}

/** Sufixo de `megamind_who` para sessão desta mesma máquina. */
export function localMark(_session_id: string, place: Locality, harness?: string): string | undefined {
  return place === "local" ? `this machine${harness && harness !== "pi" ? ` (${harness})` : ""}` : undefined;
}
