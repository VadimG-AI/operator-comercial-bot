import type { FastifyInstance } from "fastify";

import type { createOrderApprovalService } from "../../orders/orderApprovalService.js";

type OrderApprovalService = ReturnType<typeof createOrderApprovalService>;

export function registerOrderRoutes(
  app: FastifyInstance,
  approvals: OrderApprovalService,
): void {
  app.post<{ Params: { id: string } }>(
    "/api/orders/:id/approve",
    { onRequest: app.csrfProtection },
    async (request, reply) => {
      const actor = request.session.get("owner");
      if (actor === undefined) return reply.code(401).send({ status: "unauthorized" });
      const status = await approvals.approveOrder(request.params.id, actor);
      if (status === "ai_off") return reply.code(409).send({ status });
      if (status === "not_found") return reply.code(404).send({ status });
      if (status === "not_pending") return reply.code(409).send({ status });
      return { status };
    },
  );
}
