const csrfToken = async () => {
  const response = await fetch("/auth/csrf", { credentials: "same-origin" });
  if (!response.ok) throw new Error("Nu am putut obține protecția formularului");
  return (await response.json()).csrfToken;
};

const post = async (url, body) => {
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "content-type": "application/json",
      "x-csrf-token": await csrfToken(),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 409) {
    throw new Error(url.startsWith("/api/orders/")
      ? "AI_INREGISTREAZA_COMENZI e oprit sau comanda nu mai este în așteptarea aprobării."
      : "AI_RASPUNDE e oprit: răspunsul nu a fost aprobat și rămâne în listă.");
  }
  if (!response.ok) throw new Error(`Cererea a eșuat (${response.status})`);
  return response.json();
};

const refreshOperatorHandoffs = async () => {
  const target = document.querySelector("#operator-handoffs");
  if (!target) return;
  const response = await fetch("/api/operator-handoffs", { credentials: "same-origin" });
  if (!response.ok) return;
  const rows = await response.json();
  target.replaceChildren();
  if (rows.length === 0) {
    target.textContent = "Nu există conversații care necesită preluare.";
    return;
  }
  for (const row of rows) {
    const card = document.createElement("article");
    card.className = "handoff-card";
    const title = document.createElement("h3");
    title.textContent = row.customer && row.customer !== "—"
      ? `Conversația ${row.customer}`
      : `Conversația ${row.conversationReference}`;
    const latestMessage = document.createElement("p");
    latestMessage.className = "handoff-message";
    latestMessage.textContent = `Ultimul mesaj: ${row.latestInboundText ?? "—"}`;
    const product = document.createElement("p");
    product.textContent = `Produs: ${row.productName ?? "—"}`;
    const acceptedOffer = document.createElement("p");
    const formattedOffer = row.acceptedOfferTotal === null || row.acceptedOfferTotal === undefined
      ? "—"
      : new Intl.NumberFormat("ro-MD", {
          style: "currency",
          currency: "MDL",
          currencyDisplay: "code",
        })
        .format(row.acceptedOfferTotal);
    acceptedOffer.textContent = `Oferta acceptată: ${formattedOffer}`;
    const quantity = document.createElement("p");
    quantity.textContent = `Cantitate: ${row.quantity ?? "—"}`;
    const delivery = document.createElement("p");
    delivery.textContent = `Livrare: ${row.deliverySummary ?? "—"}`;
    const reason = document.createElement("p");
    reason.textContent = `Motiv: ${row.reasonLabel}`;
    const action = document.createElement("p");
    action.textContent = `Acțiune recomandată: ${row.recommendedActionLabel}`;
    const openedAt = new Date(row.createdAt).toLocaleString("ro-MD", {
      dateStyle: "short",
      timeStyle: "short",
    });
    const status = document.createElement("p");
    status.textContent = `${row.status} · ${openedAt}`;
    const takeover = document.createElement("button");
    takeover.type = "button";
    takeover.textContent = "Preia manual";
    takeover.addEventListener("click", async () => {
      takeover.disabled = true;
      try {
        await post(`/api/conversations/${encodeURIComponent(row.conversationId)}/takeover`, {});
        await Promise.all([refreshOperatorHandoffs(), refreshPendingReplies()]);
      } catch (error) {
        takeover.disabled = false;
        window.alert(error instanceof Error ? error.message : "Preluarea a eșuat");
      }
    });
    card.append(title, latestMessage, product, acceptedOffer, quantity, delivery, reason, action, status, takeover);
    target.append(card);
  }
};

const refreshPendingOrders = async () => {
  const target = document.querySelector("#pending-orders");
  if (!target) return;
  const response = await fetch("/api/orders/pending", { credentials: "same-origin" });
  if (!response.ok) return;
  const rows = await response.json();
  target.replaceChildren();
  if (rows.length === 0) {
    target.textContent = "Nu există comenzi în așteptarea aprobării.";
    return;
  }
  for (const row of rows) {
    const card = document.createElement("article");
    card.className = "order-card";
    const customer = document.createElement("h3");
    customer.textContent = `${row.customerName} · ${row.phone}`;
    const address = document.createElement("p");
    address.textContent = `Adresă: ${row.address}`;
    const product = document.createElement("p");
    product.textContent = `${row.productName} (${row.sku}) · ${row.quantity} buc. × ${Number(row.unitPrice).toFixed(2)} MDL`;
    const total = document.createElement("p");
    total.textContent = `Total ofertă: ${Number(row.offerTotal).toFixed(2)} MDL`;
    const approve = document.createElement("button");
    approve.type = "button";
    approve.textContent = "Aprobă și înregistrează";
    approve.addEventListener("click", async () => {
      approve.disabled = true;
      try {
        await post(`/api/orders/${encodeURIComponent(row.id)}/approve`, {});
        await refreshPendingOrders();
      } catch (error) {
        approve.disabled = false;
        window.alert(error instanceof Error ? error.message : "Aprobarea comenzii a eșuat");
      }
    });
    card.append(customer, address, product, total, approve);
    target.append(card);
  }
};

const refreshPendingReplies = async () => {
  const target = document.querySelector("#pending-replies");
  if (!target) return;
  const response = await fetch("/api/replies/pending", { credentials: "same-origin" });
  if (!response.ok) return;
  const rows = await response.json();
  target.replaceChildren();
  if (rows.length === 0) {
    target.textContent = "Nu există răspunsuri în așteptare.";
    return;
  }
  for (const row of rows) {
    const card = document.createElement("article");
    card.className = "reply-card";
    const title = document.createElement("h3");
    const time = new Date(row.createdAt).toLocaleTimeString("ro-MD", { hour: "2-digit", minute: "2-digit" });
    const kind = row.kind === "follow_up" ? "Revenire" : "Răspuns";
    title.textContent = row.customer === "Client necunoscut" ? `${kind} · ${time}` : `${kind} · ${time} · ${row.customer}`;
    const inbound = document.createElement("p");
    inbound.textContent = `Ultimul mesaj al clientului: ${row.inboundText}`;
    const label = document.createElement("label");
    label.textContent = "Răspuns propus";
    const editor = document.createElement("textarea");
    editor.value = row.proposedText;
    editor.maxLength = 1000;
    editor.rows = 8;
    const approve = document.createElement("button");
    approve.type = "button";
    approve.textContent = "Aprobă și pune în coadă";
    approve.addEventListener("click", async () => {
      approve.disabled = true;
      try {
        await post(`/api/replies/${encodeURIComponent(row.id)}/approve`, {
          editedText: editor.value,
        });
        await refreshPendingReplies();
      } catch (error) {
        approve.disabled = false;
        window.alert(error instanceof Error ? error.message : "Aprobarea a eșuat");
      }
    });
    const takeover = document.createElement("button");
    takeover.type = "button";
    takeover.textContent = "Preia manual";
    takeover.addEventListener("click", async () => {
      takeover.disabled = true;
      try {
        await post(`/api/conversations/${encodeURIComponent(row.conversationId)}/takeover`, {});
        await Promise.all([refreshPendingReplies(), refreshOperatorHandoffs()]);
      } catch (error) {
        takeover.disabled = false;
        window.alert(error instanceof Error ? error.message : "Preluarea a eșuat");
      }
    });
    label.append(editor);
    card.append(title, inbound, label, approve, takeover);
    target.append(card);
  }
};

for (const button of document.querySelectorAll("button[data-switch]")) {
  button.addEventListener("click", async () => {
    const enabled = button.getAttribute("aria-pressed") !== "true";
    button.disabled = true;
    try {
      await post(`/api/control/switches/${encodeURIComponent(button.dataset.switch)}`, {
        enabled,
        reason: enabled ? "Activare controlată din dashboard" : "Oprire din dashboard",
      });
      button.setAttribute("aria-pressed", String(enabled));
      button.textContent = enabled ? "Pornit" : "Oprit";
    } catch (error) {
      window.alert(error instanceof Error ? error.message : "Schimbarea a eșuat");
    } finally {
      button.disabled = false;
    }
  });
}

refreshPendingReplies();
refreshPendingOrders();
refreshOperatorHandoffs();
setInterval(refreshPendingReplies, 15000);
setInterval(refreshPendingOrders, 15000);
setInterval(refreshOperatorHandoffs, 15000);
