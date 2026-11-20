import type { FastifyInstance } from "fastify";

import type {
  RuntimeSwitchName,
  createRuntimeSwitchService,
} from "../../control/runtimeSwitches.js";

type RuntimeSwitchService = ReturnType<typeof createRuntimeSwitchService>;

export function registerControlRoutes(
  app: FastifyInstance,
  switches: RuntimeSwitchService,
): void {
  app.post<{
    Params: { name: RuntimeSwitchName };
    Body: { enabled?: boolean; reason?: string };
  }>(
    "/api/control/switches/:name",
    { onRequest: app.csrfProtection },
    async (request, reply) => {
      const actor = request.session.get("owner");
      if (actor === undefined) return reply.code(401).send({ status: "unauthorized" });
      if (
        !["AI_RASPUNDE", "AI_INREGISTREAZA_COMENZI"].includes(
          request.params.name,
        ) ||
        typeof request.body?.enabled !== "boolean" ||
        typeof request.body?.reason !== "string" ||
        request.body.reason.trim().length === 0
      ) {
        return reply.code(400).send({ status: "invalid_request" });
      }
      const changed = await switches.setSwitch(
        request.params.name,
        request.body.enabled,
        actor,
        request.body.reason.trim(),
      );
      return { status: "changed", switch: changed };
    },
  );
}
