// Limite de timp pentru apelurile externe. Un apel blocat nu mai ține workerul serial
// minute întregi (incidentul din 05.11.2026, audit H-1 din 10.11.2026).
// Reîncercările le face coada de joburi (30 s, apoi 5 min), nu SDK-ul.
export const OPENAI_TIMEOUT_MS = 25_000;
export const GOOGLE_SHEETS_TIMEOUT_MS = 20_000;
