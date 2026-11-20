import type { SystemStatusView } from "./viewModels.js";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]!);
}

// Proprietarul (03.11.2026): în panou rămân numai comutatoarele și răspunsurile de aprobat.
export function renderDashboard(status: SystemStatusView): string {
  return `<!doctype html>
<html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Skin Look — control AI</title><link rel="stylesheet" href="/assets/dashboard.css"></head>
<body><main tabindex="0"><h1>Control AI Skin Look</h1>
<section aria-labelledby="control-title"><h2 id="control-title">Întrerupătoare</h2>
<label for="switch-ai-raspunde">AI răspunde</label>
<button id="switch-ai-raspunde" type="button" data-switch="AI_RASPUNDE" aria-pressed="${status.switches.AI_RASPUNDE}">${status.switches.AI_RASPUNDE ? "Pornit" : "Oprit"}</button>
<label for="switch-ai-comenzi">AI înregistrează comenzi</label>
<button id="switch-ai-comenzi" type="button" data-switch="AI_INREGISTREAZA_COMENZI" aria-pressed="${status.switches.AI_INREGISTREAZA_COMENZI}">${status.switches.AI_INREGISTREAZA_COMENZI ? "Pornit" : "Oprit"}</button>
</section><section aria-labelledby="pending-title"><h2 id="pending-title">Răspunsuri în așteptarea aprobării</h2>
<p>Poți modifica textul înainte de aprobare. Pleacă numai ce aprobi și numai cu „AI răspunde” pornit.</p>
<div id="pending-replies" aria-live="polite"></div></section>
<section aria-labelledby="pending-orders-title"><h2 id="pending-orders-title">Comenzi în așteptarea aprobării</h2>
<p>Verifică datele și oferta exactă înainte să înregistrezi comanda în CRM.</p>
<div id="pending-orders" aria-live="polite"></div></section>
<section aria-labelledby="operator-title"><h2 id="operator-title">Necesită operator</h2>
<div id="operator-handoffs" aria-live="polite"></div></section>
</main><script src="/assets/dashboard.js" defer></script></body></html>`;
}
