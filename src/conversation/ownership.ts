export type SalesOwner = "ai" | "human" | "operator_required";
export type SalesOwnerSource = "system" | "meta" | "dashboard" | "ai";

export type SalesOwnership = {
  owner: SalesOwner;
  ownerSource: SalesOwnerSource;
  ownerUntil: Date | null;
};

// După ultimul mesaj al operatorului din Meta, AI-ul tace 60 de minute; fiecare mesaj nou al
// operatorului repornește pauza. Decizia proprietarului, 12.11.2026 (audit G-6).
export const OPERATOR_PAUSE_MS = 60 * 60 * 1_000;

export function claimHumanOwnership(
  reason: "meta" | "dashboard",
  expiresAt: Date | null,
): SalesOwnership {
  if (reason === "meta" && expiresAt === null) {
    throw new Error("meta_human_ownership_requires_expiry");
  }
  if (reason === "dashboard" && expiresAt !== null) {
    throw new Error("dashboard_human_ownership_must_not_expire");
  }

  return {
    owner: "human",
    ownerSource: reason,
    ownerUntil: expiresAt,
  };
}

export function resolveOutboundOwnership(
  state: SalesOwnership,
  isOwnOutbound: boolean,
  now: Date,
): SalesOwnership {
  if (
    isOwnOutbound ||
    state.owner === "operator_required" ||
    (state.owner === "human" && state.ownerSource === "dashboard")
  ) {
    return state;
  }

  return claimHumanOwnership(
    "meta",
    new Date(now.getTime() + OPERATOR_PAUSE_MS),
  );
}

export function resolveInboundOwnership(
  state: SalesOwnership,
  now: Date,
): SalesOwnership {
  if (
    state.owner !== "human" ||
    state.ownerSource !== "meta" ||
    state.ownerUntil === null ||
    now.getTime() < state.ownerUntil.getTime()
  ) {
    return state;
  }

  return {
    owner: "ai",
    ownerSource: "system",
    ownerUntil: null,
  };
}
