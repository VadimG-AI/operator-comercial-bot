/**
 * Scriptul butoanelor de status din fișa comenzii (B05 pas 5), pus în pagină de `crmPages.ts`. Stă inline, ca scriptul
 * formularului „Comandă nouă”: nu depinde de un fișier static în plus la publicare.
 *
 * La click pe un buton (`data-action`) cere, dacă butonul are `data-confirm="1"`, o confirmare simplă (`confirm()`), ia un token
 * CSRF (`/auth/csrf`) și trimite `{ action, idempotencyKey }` la `/crm/api/comenzi/<id>/status`. Tot ce vine de la server intră
 * în pagină cu `textContent`, niciodată ca HTML (aceleași reguli ca scriptul formularului).
 *
 * Cheia de idempotență a unei acțiuni rămâne aceeași până primește un răspuns de la server: dacă răspunsul se pierde (rețea),
 * următorul click retrimite aceeași cheie, deci schimbarea nu se dublează. După succes pagina se reîncarcă, ca statusurile și
 * butoanele permise să fie cele noi.
 */
export const CRM_ORDER_STATUS_SCRIPT = String.raw`(function () {
  "use strict";

  var box = document.getElementById("status-actions");
  var resultBox = document.getElementById("status-result");
  if (!box || !resultBox) return;

  var orderId = box.getAttribute("data-order-id");
  var buttons = box.querySelectorAll("button[data-action]");
  var keys = {};
  var submitting = false;

  function newKey() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID();
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.prototype.map
      .call(bytes, function (value) {
        return ("0" + value.toString(16)).slice(-2);
      })
      .join("");
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function showResult(kind, message) {
    resultBox.textContent = "";
    resultBox.className = "crm-result crm-result-" + kind;
    resultBox.appendChild(el("p", "", message));
  }

  function setDisabled(disabled) {
    for (var index = 0; index < buttons.length; index += 1) buttons[index].disabled = disabled;
  }

  function handleResponse(result, action) {
    var data = result.data || {};
    // Orice răspuns al serverului încheie încercarea: o nouă încercare primește o cheie nouă.
    delete keys[action];
    if (result.status === 200) {
      showResult("ok", data.message || "Statusul a fost schimbat.");
      // Butoanele rămân dezactivate până la reîncărcare: pagina arată starea nouă și acțiunile care mai sunt permise.
      setTimeout(function () {
        window.location.reload();
      }, 1500);
      return true;
    }
    if (result.status === 400 || result.status === 409 || result.status === 503) {
      showResult(result.status === 409 ? "warn" : "error", data.message || "Statusul nu a fost schimbat.");
    } else if (result.status === 401) {
      showResult("error", "Sesiunea a expirat. Autentifică-te din nou.");
    } else if (result.status === 403) {
      showResult("error", "Nu ai dreptul să schimbi statusul acestei comenzi.");
    } else if (result.status === 404) {
      showResult("error", "Comanda nu a fost găsită.");
    } else {
      showResult("error", "Statusul nu a fost schimbat (eroare " + result.status + "). Încearcă din nou.");
    }
    return false;
  }

  function run(button) {
    if (submitting) return;
    var action = button.getAttribute("data-action");
    var label = button.getAttribute("data-label") || action;
    if (button.getAttribute("data-confirm") === "1" && !window.confirm("Confirmi schimbarea statusului în „" + label + "”?")) return;
    submitting = true;
    setDisabled(true);
    showResult("info", "Se salvează…");
    if (!keys[action]) keys[action] = newKey();
    var changed = false;
    fetch("/auth/csrf", { credentials: "same-origin" })
      .then(function (response) {
        if (!response.ok) throw new Error("csrf");
        return response.json();
      })
      .then(function (token) {
        return fetch("/crm/api/comenzi/" + encodeURIComponent(orderId) + "/status", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-csrf-token": token.csrfToken },
          body: JSON.stringify({ action: action, idempotencyKey: keys[action] })
        });
      })
      .then(function (response) {
        return response
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { status: response.status, data: data };
          });
      })
      .then(function (result) {
        changed = handleResponse(result, action);
      })
      .catch(function () {
        showResult("error", "Nu am putut trimite schimbarea. Verifică conexiunea și încearcă din nou; schimbarea nu se dublează.");
      })
      .then(function () {
        submitting = false;
        if (!changed) setDisabled(false);
      });
  }

  buttons.forEach(function (button) {
    button.addEventListener("click", function () {
      run(button);
    });
  });
})();
`;
