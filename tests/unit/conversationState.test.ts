import { describe, expect, test } from "vitest";

import {
  deriveConversationState,
  detectProvidedOrderFields,
} from "../../src/ai/conversationState.js";

describe("deriveConversationState", () => {
  test("does not request phone or address already supplied", () => {
    const facts = deriveConversationState({
      messages: [
        { role: "customer", text: "Vreau crema pentru călcâie." },
        { role: "assistant", text: "Pentru comandă am nevoie de date." },
        {
          role: "customer",
          text: "Sunt Ana, telefon 060000000, adresa Chișinău, str. Test 1.",
        },
      ],
      knownOrder: {
        phone: "060000000",
        address: "Chișinău, str. Test 1",
        productSku: "ME1010",
        quantity: 1,
      },
    });

    expect(facts.missingOrderFields).toEqual(["customerName"]);
    expect(facts.knownOrder.phone).toBe("060000000");
    expect(facts.knownOrder.address).toContain("Chișinău");
    expect(facts.maxQuestionsPerReply).toBe(1);
  });

  test("keeps customerName missing until both name and surname are known", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Mă numesc Ana." }],
      knownOrder: {
        customerName: "Ana",
        phone: "060000000",
        address: "Chișinău, str. Test 1",
        productSku: "ME1010",
        quantity: 1,
      },
      mainProductConfirmed: true,
    });

    expect(facts.missingOrderFields).toEqual(["customerName"]);
  });

  test("keeps Russian when the customer conversation is Russian", () => {
    const facts = deriveConversationState({
      messages: [
        { role: "customer", text: "Здравствуйте, хочу заказать крем." },
        { role: "assistant", text: "Какой крем вас интересует?" },
        { role: "customer", text: "Крем для пяток." },
      ],
      knownOrder: {},
    });

    expect(facts.language).toBe("RU");
  });

  test("uses the latest customer message instead of an older bilingual button for language", () => {
    const facts = deriveConversationState({
      messages: [
        { role: "customer", text: "Cum comand? / Как заказать?" },
        { role: "customer", text: "Care este prețul?" },
      ],
      knownOrder: {},
    });

    expect(facts.language).toBe("RO");
  });

  test("uses the first script of a bilingual customer button", () => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Cum comand? / Как заказать?" }],
      knownOrder: {},
    });

    expect(facts.language).toBe("RO");
  });

  test("detects supplied order fields without retaining their raw PII values", () => {
    const provided = detectProvidedOrderFields([
      {
        role: "customer",
        text: "Caraiani alecsandra, c. Ursoaia, r. Cahul, 060000000",
      },
    ]);

    expect(provided).toEqual({
      customerName: "[provided-name] [provided-surname]",
      phone: "[provided-phone]",
      address: "[provided-address]",
    });
    expect(JSON.stringify(provided)).not.toContain("Caraiani");
    expect(JSON.stringify(provided)).not.toContain("060000000");

    const facts = deriveConversationState({
      messages: [{ role: "customer", text: "Datele au fost furnizate." }],
      knownOrder: { ...provided, productSku: "C435-2", quantity: 1 },
    });
    expect(facts.missingOrderFields).toEqual([]);
  });

  test.each([
    "Cât costă crema?",
    "Vreau și un rimel bun.",
    "Как этим пользоваться?",
    "Добавьте ещё.",
  ])("detects an information or clarification request: %s", (text) => {
    const facts = deriveConversationState({
      messages: [{ role: "customer", text }],
      knownOrder: {},
    });

    expect(facts.signals.informationRequest).toBe(true);
  });

  test("counts two explicit upsell refusals without losing main confirmation", () => {
    const facts = deriveConversationState({
      messages: [
        { role: "customer", text: "Confirm crema." },
        { role: "assistant", text: "Adăugăm și polizorul?" },
        { role: "customer", text: "Nu, mulțumesc." },
        { role: "assistant", text: "Poate varianta simplă?" },
        { role: "customer", text: "Nu, rămâne doar crema." },
      ],
      knownOrder: {
        customerName: "Ana",
        phone: "060000000",
        address: "Chișinău",
        productSku: "ME1010",
        quantity: 1,
      },
      mainProductConfirmed: true,
    });

    expect(facts.mainProductConfirmed).toBe(true);
    expect(facts.upsellRefusals).toBe(2);
  });
});
