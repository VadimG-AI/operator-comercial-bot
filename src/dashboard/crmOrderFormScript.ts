/**
 * Scriptul formularului „Comandă nouă” (B05 pas 3), pus în pagină de `crmPages.ts`. Stă inline, ca scriptul paginii
 * de login: nu depinde de un fișier static în plus la publicare.
 *
 * Face patru lucruri: caută clientul după telefon (`/crm/api/clienti`), caută produse (`/crm/api/produse`),
 * ține liniile comenzii cu totalul live și trimite comanda (`/crm/api/comenzi`, cu CSRF și cheie de idempotență).
 * Tot ce vine de la server intră în pagină cu `textContent`, niciodată ca HTML. Fiecare dintre ultimele comenzi ale
 * clientului e un link spre fișa ei (`/crm/comenzi/<id>`, B05 pas 4).
 *
 * Prețul liniei se calculează ca pe server (`defaultLinePricing`): oferta exactă a cantității dă totalul ei, altfel
 * prețul unitar (oferta de 1 bucată) × cantitatea. Serverul recalculează; ecranul arată doar previzualizarea.
 */
export const CRM_ORDER_FORM_SCRIPT = String.raw`(function () {
  "use strict";

  var phoneInput = document.getElementById("phone");
  var nameInput = document.getElementById("name");
  var addressInput = document.getElementById("address");
  var courierSelect = document.getElementById("courier");
  var sourceSelect = document.getElementById("source");
  var pageSelect = document.getElementById("page");
  var commentInput = document.getElementById("comment");
  var customerBox = document.getElementById("customer-result");
  var searchInput = document.getElementById("product-search");
  var resultsList = document.getElementById("product-results");
  var linesBox = document.getElementById("lines");
  var totalBox = document.getElementById("total");
  var form = document.getElementById("order-form");
  var saveButton = document.getElementById("save");
  var resultBox = document.getElementById("result");

  var lines = [];
  var submitting = false;
  var idempotencyKey = newKey();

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

  function money(cents) {
    return (cents / 100).toFixed(2);
  }

  function debounce(work, delay) {
    var timer = null;
    return function () {
      clearTimeout(timer);
      timer = setTimeout(work, delay);
    };
  }

  function getJson(url) {
    return fetch(url, { credentials: "same-origin" }).then(function (response) {
      return response
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          return { status: response.status, data: data };
        });
    });
  }

  /* ---------------------------------------------------------------- client după telefon */

  var phoneSequence = 0;

  function renderCustomer(data) {
    customerBox.textContent = "";
    if (!data.customer) {
      customerBox.appendChild(el("p", "crm-hint", "Client nou: nu există comenzi cu acest telefon."));
      return;
    }
    var title = "Client cunoscut";
    if (data.customer.name) title += ": " + data.customer.name;
    if (data.customer.phone) title += " · " + data.customer.phone;
    customerBox.appendChild(el("p", "crm-customer", title));
    if (!data.orders || data.orders.length === 0) {
      customerBox.appendChild(el("p", "crm-hint", "Nicio comandă încă."));
      return;
    }
    customerBox.appendChild(el("p", "crm-hint", "Ultimele comenzi (ambele pagini):"));
    var list = el("ul", "crm-orders");
    data.orders.forEach(function (order) {
      var parts = [order.date];
      if (order.crmId) parts.push(order.crmId);
      if (order.page) parts.push(order.page);
      if (order.products) parts.push(order.products);
      parts.push(order.total + " MDL");
      parts.push(order.status);
      var item = el("li");
      if (order.id) {
        // Link spre fișa comenzii, într-o filă nouă, ca formularul început să nu se piardă.
        var link = el("a", "", parts.join(" · "));
        link.href = "/crm/comenzi/" + encodeURIComponent(order.id);
        link.target = "_blank";
        link.rel = "noopener";
        item.appendChild(link);
      } else {
        item.textContent = parts.join(" · ");
      }
      list.appendChild(item);
    });
    customerBox.appendChild(list);
  }

  function searchPhone() {
    var value = phoneInput.value.trim();
    customerBox.textContent = "";
    if (value.replace(/\D/g, "").length < 8) return;
    var sequence = ++phoneSequence;
    getJson("/crm/api/clienti?telefon=" + encodeURIComponent(value))
      .then(function (result) {
        if (sequence !== phoneSequence) return;
        if (result.status === 200) return renderCustomer(result.data);
        var message = "Căutarea după telefon a eșuat (" + result.status + ").";
        if (result.status === 400 && result.data.message) message = result.data.message;
        if (result.status === 401) message = "Sesiunea a expirat. Autentifică-te din nou.";
        customerBox.textContent = "";
        customerBox.appendChild(el("p", "crm-hint", message));
      })
      .catch(function () {
        if (sequence !== phoneSequence) return;
        customerBox.textContent = "";
        customerBox.appendChild(el("p", "crm-hint", "Căutarea după telefon a eșuat. Verifică conexiunea."));
      });
  }

  /* ---------------------------------------------------------------- produse și linii */

  var productSequence = 0;

  function searchProducts() {
    var value = searchInput.value.trim();
    resultsList.textContent = "";
    if (value.length < 2) return;
    var sequence = ++productSequence;
    getJson("/crm/api/produse?q=" + encodeURIComponent(value))
      .then(function (result) {
        if (sequence !== productSequence) return;
        resultsList.textContent = "";
        if (result.status !== 200) {
          resultsList.appendChild(el("li", "crm-hint", "Căutarea produselor a eșuat (" + result.status + ")."));
          return;
        }
        if (!result.data.products || result.data.products.length === 0) {
          resultsList.appendChild(el("li", "crm-hint", "Niciun produs găsit."));
          return;
        }
        result.data.products.forEach(function (product) {
          var prices = product.offers
            .map(function (offer) {
              return offer.quantity + " buc. " + money(offer.priceCents);
            })
            .join(" · ");
          var button = el("button", "crm-product", product.sku + " — " + product.name + " · " + prices);
          button.type = "button";
          button.addEventListener("click", function () {
            addLine(product);
          });
          var item = el("li");
          item.appendChild(button);
          resultsList.appendChild(item);
        });
      })
      .catch(function () {
        if (sequence !== productSequence) return;
        resultsList.textContent = "";
        resultsList.appendChild(el("li", "crm-hint", "Căutarea produselor a eșuat. Verifică conexiunea."));
      });
  }

  function defaultPricing(product, quantity) {
    var exact = null;
    var single = null;
    product.offers.forEach(function (offer) {
      if (offer.quantity === quantity) exact = offer;
      if (offer.quantity === 1) single = offer;
    });
    if (exact) return { unit: Math.round(exact.priceCents / quantity), total: exact.priceCents };
    if (single) return { unit: single.priceCents, total: single.priceCents * quantity };
    return null;
  }

  /* Prețul și totalul liniei, după regulile de pe server; custom = operatorul a schimbat prețul. */
  function priceOf(line) {
    var catalog = defaultPricing(line.product, line.quantity);
    if (line.unitCents === null) {
      if (catalog === null) return { unit: 0, total: 0, custom: false, noOffer: true, catalogUnit: null };
      return { unit: catalog.unit, total: catalog.total, custom: false, noOffer: false, catalogUnit: catalog.unit };
    }
    return {
      unit: line.unitCents,
      total: line.unitCents * line.quantity,
      custom: true,
      noOffer: false,
      catalogUnit: catalog === null ? null : catalog.unit
    };
  }

  function parseMoney(text) {
    var value = text.trim().replace(",", ".");
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(value)) return null;
    return Math.round(parseFloat(value) * 100);
  }

  function refreshTotal() {
    var total = 0;
    lines.forEach(function (line) {
      total += priceOf(line).total;
    });
    totalBox.textContent = money(total);
  }

  function refreshLine(line, keepPriceField) {
    var price = priceOf(line);
    if (!keepPriceField) line.nodes.unit.value = money(price.unit);
    line.nodes.total.textContent = money(price.total);
    line.nodes.reasonWrap.hidden = !price.custom;
    if (price.noOffer) {
      line.nodes.catalog.textContent = "Nu există ofertă activă pentru această cantitate.";
    } else if (price.catalogUnit === null) {
      line.nodes.catalog.textContent = "";
    } else {
      line.nodes.catalog.textContent = "Preț din catalog: " + money(price.catalogUnit) + " MDL/buc.";
    }
    refreshTotal();
  }

  function renderLines() {
    linesBox.textContent = "";
    if (lines.length === 0) {
      linesBox.appendChild(el("p", "crm-hint", "Nu ai adăugat niciun produs."));
      refreshTotal();
      return;
    }
    lines.forEach(function (line) {
      var card = el("article", "crm-line");
      card.appendChild(el("h3", "", line.product.sku + " — " + line.product.name));

      var quantityLabel = el("label", "", "Cantitate");
      var quantity = el("input");
      quantity.type = "number";
      quantity.min = "1";
      quantity.max = "99";
      quantity.step = "1";
      quantity.value = String(line.quantity);
      quantityLabel.appendChild(quantity);

      var unitLabel = el("label", "", "Preț pe bucată (MDL)");
      var unit = el("input");
      unit.type = "text";
      unit.setAttribute("inputmode", "decimal");
      unitLabel.appendChild(unit);

      var reasonWrap = el("label", "", "Motivul prețului (obligatoriu dacă prețul diferă de catalog)");
      var reason = el("input");
      reason.type = "text";
      reason.maxLength = 500;
      reason.value = line.reason;
      reasonWrap.appendChild(reason);

      var catalog = el("p", "crm-hint");
      var totalLine = el("p", "");
      totalLine.appendChild(document.createTextNode("Total linie: "));
      var total = el("strong");
      totalLine.appendChild(total);
      totalLine.appendChild(document.createTextNode(" MDL"));

      var remove = el("button", "crm-remove", "Șterge produsul");
      remove.type = "button";

      line.nodes = { quantity: quantity, unit: unit, reasonWrap: reasonWrap, reason: reason, catalog: catalog, total: total };

      quantity.addEventListener("input", function () {
        var value = parseInt(quantity.value, 10);
        if (isNaN(value) || value < 1 || value > 99) return;
        line.quantity = value;
        refreshLine(line, line.unitCents !== null);
      });
      unit.addEventListener("input", function () {
        var cents = parseMoney(unit.value);
        unit.setAttribute("aria-invalid", cents === null ? "true" : "false");
        if (cents === null) return;
        var catalogPrice = defaultPricing(line.product, line.quantity);
        line.unitCents = catalogPrice !== null && catalogPrice.unit === cents ? null : cents;
        refreshLine(line, true);
      });
      reason.addEventListener("input", function () {
        line.reason = reason.value;
      });
      remove.addEventListener("click", function () {
        lines.splice(lines.indexOf(line), 1);
        renderLines();
      });

      card.appendChild(quantityLabel);
      card.appendChild(unitLabel);
      card.appendChild(reasonWrap);
      card.appendChild(catalog);
      card.appendChild(totalLine);
      card.appendChild(remove);
      linesBox.appendChild(card);
      refreshLine(line, false);
    });
  }

  function addLine(product) {
    for (var index = 0; index < lines.length; index += 1) {
      if (lines[index].product.sku === product.sku) {
        lines[index].quantity = Math.min(99, lines[index].quantity + 1);
        renderLines();
        return;
      }
    }
    lines.push({ product: product, quantity: 1, unitCents: null, reason: "", nodes: null });
    searchInput.value = "";
    resultsList.textContent = "";
    renderLines();
  }

  /* ---------------------------------------------------------------- trimiterea */

  function showResult(kind, message, details) {
    resultBox.textContent = "";
    resultBox.className = "crm-result crm-result-" + kind;
    resultBox.appendChild(el("p", "", message));
    if (details && details.length > 0) {
      var list = el("ul");
      details.forEach(function (detail) {
        list.appendChild(el("li", "", detail));
      });
      resultBox.appendChild(list);
    }
  }

  function payload() {
    var data = {
      idempotencyKey: idempotencyKey,
      phone: phoneInput.value,
      name: nameInput.value,
      address: addressInput.value,
      courier: courierSelect.value,
      source: sourceSelect.value,
      comment: commentInput.value,
      lines: lines.map(function (line) {
        var item = { sku: line.product.sku, quantity: line.quantity };
        if (line.unitCents !== null) {
          item.price = money(line.unitCents);
          item.priceReason = line.reason;
        }
        return item;
      })
    };
    if (pageSelect) data.page = pageSelect.value;
    return data;
  }

  function resetForm() {
    phoneInput.value = "";
    nameInput.value = "";
    addressInput.value = "";
    commentInput.value = "";
    courierSelect.selectedIndex = 0;
    sourceSelect.value = sourceSelect.getAttribute("data-default") || sourceSelect.options[0].value;
    customerBox.textContent = "";
    searchInput.value = "";
    resultsList.textContent = "";
    lines = [];
    renderLines();
    idempotencyKey = newKey();
  }

  function handleResponse(result) {
    var data = result.data || {};
    if (result.status === 201 || result.status === 200) {
      var kind = data.sheet && data.sheet.status === "written" ? "ok" : "warn";
      var message = data.message || "Comanda a fost salvată.";
      if (data.orderId) message += " ID intern: " + String(data.orderId).slice(0, 8) + ".";
      if (data.totalAmount) message += " Total: " + data.totalAmount + " MDL.";
      resetForm();
      showResult(kind, message);
      return;
    }
    if (result.status === 400) {
      var details = (data.errors || []).map(function (error) {
        return error.message;
      });
      showResult("error", "Comanda nu a fost salvată. Corectează și încearcă din nou:", details);
      return;
    }
    if (result.status === 401) return showResult("error", "Sesiunea a expirat. Autentifică-te din nou.");
    if (result.status === 403) return showResult("error", "Nu ai dreptul să creezi comenzi pe această pagină.");
    if (result.status === 503 && data.message) return showResult("error", data.message);
    showResult("error", "Comanda nu a fost salvată (eroare " + result.status + "). Încearcă din nou.");
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (submitting) return;
    submitting = true;
    saveButton.disabled = true;
    showResult("info", "Se salvează…");
    fetch("/auth/csrf", { credentials: "same-origin" })
      .then(function (response) {
        if (!response.ok) throw new Error("csrf");
        return response.json();
      })
      .then(function (token) {
        return fetch("/crm/api/comenzi", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json", "x-csrf-token": token.csrfToken },
          body: JSON.stringify(payload())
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
      .then(handleResponse)
      .catch(function () {
        showResult("error", "Nu am putut trimite comanda. Verifică conexiunea și încearcă din nou; comanda nu se dublează.");
      })
      .then(function () {
        submitting = false;
        saveButton.disabled = false;
      });
  });

  phoneInput.addEventListener("input", debounce(searchPhone, 500));
  searchInput.addEventListener("input", debounce(searchProducts, 300));
  renderLines();
})();
`;
