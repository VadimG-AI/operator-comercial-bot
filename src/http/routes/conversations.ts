import type { FastifyInstance } from "fastify";

import type { ConversationControl } from "../../control/conversationControl.js";

export function registerConversationRoutes(
  app: FastifyInstance,
  control: ConversationControl,
): void {
  const action = (kind: "takeover" | "resume") =>
    async (request: { params: { id: string }; session: { get(key: "owner"): string | undefined } }, reply: { code(code: number): { send(body: unknown): unknown } }) => {
      const actor = request.session.get("owner");
      if (actor === undefined) return reply.code(401).send({ status: "unauthorized" });
      await control[kind](request.params.id, actor);
      return { status: kind === "takeover" ? "taken_over" : "resumed" };
    };
  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/takeover",
    { onRequest: app.csrfProtection },
    action("takeover"),
  );
  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/resume",
    { onRequest: app.csrfProtection },
    action("resume"),
  );
  app.post<{ Params: { replyId: string }; Body: { editedText?: string } }>(
    "/api/replies/:replyId/approve",
    { onRequest: app.csrfProtection },
    async (request, reply) => {
      const actor = request.session.get("owner");
      if (actor === undefined) return reply.code(401).send({ status: "unauthorized" });
      if (typeof request.body?.editedText !== "string" || request.body.editedText.trim() === "") {
        return reply.code(400).send({ status: "invalid_request" });
      }
      const status = await control.approveReply(
        request.params.replyId,
        request.body.editedText,
        actor,
      );
      if (status === "ai_off") return reply.code(409).send({ status });
      return { status };
    },
  );
}
