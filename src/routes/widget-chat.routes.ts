import { Router } from "express";
import type { RagService } from "../retrieval/rag-service.js";
import type { ProjectRepository } from "../db/project-repository.js";
import type { ChunkRepository } from "../db/chunk-repository.js";
import {
  createWidgetAuthMiddleware,
  type AuthenticatedRequest,
} from "../auth/auth-middleware.js";
import {
  MissingByokConfigError,
  FreeTierLimitError,
  resolveProjectExecutionContext,
} from "../projects/byok-context.js";
import { createRateLimiter } from "../middleware/rate-limit.js";

export function createWidgetChatRouter(
  ragService: RagService,
  projectRepo: ProjectRepository,
  defaultChunkRepo: ChunkRepository
): Router {
  const router = Router();
  const verifyWidget = createWidgetAuthMiddleware(projectRepo);

  const chatLimiter = createRateLimiter({
    keyPrefix: "widget-chat",
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.RATE_LIMIT_CHAT_MAX || 20),
    keyGenerator: (req) => {
      const authReq = req as AuthenticatedRequest;
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      return `${ip}:${authReq.project?.id || "unknown"}`;
    },
    message: "Chat rate limit exceeded. Please wait a moment before sending more messages.",
  });

  // 1. Fetch live widget configuration (branding, colors, suggested questions)
  router.get("/widget/config", verifyWidget, async (req: AuthenticatedRequest, res) => {
    const project = req.project!;
    res.json({
      projectId: project.id,
      name: project.name,
      category: project.category,
      widgetConfig: project.widgetConfig,
    });
  });

  // 2. Chat Query Endpoint (Called by embeddable widget or public client integration)
  router.post("/chat", verifyWidget, chatLimiter, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { query } = req.body || {};

      if (!query || typeof query !== "string" || !query.trim()) {
        res.status(400).json({ error: "A non-empty query string is required." });
        return;
      }

      const project = req.project!;
      const executionContext = await resolveProjectExecutionContext(
        project,
        defaultChunkRepo,
        "query"   // gate & enforce free-tier query quota
      );

      // Retrieve answer with strict tenant isolation, BYOK keys, and domain-specific persona
      const result = await ragService.answer(
        query.trim(),
        undefined, // search all knowledge bases within this project
        project.id, // STRICT PROJECT / TENANT ISOLATION
        project.aiPersona?.systemPrompt,
        executionContext
      );

      // Asynchronously increment stats and free-tier query quota
      projectRepo.updateProject(project.id, {
        stats: {
          documentCount: project.stats?.documentCount || 0,
          chunkCount: project.stats?.chunkCount || 0,
          totalQueries: (project.stats?.totalQueries || 0) + 1,
        },
        ...(executionContext.isFreeTier
          ? {
              freeQuota: {
                docsUploaded: project.freeQuota?.docsUploaded ?? 0,
                queriesUsed: (project.freeQuota?.queriesUsed ?? 0) + 1,
              },
            }
          : {}),
      }).catch(() => {});

      res.json({
        ...result,
        projectId: project.id,
        botTitle: project.widgetConfig?.title || project.name,
      });
    } catch (err) {
      if (err instanceof FreeTierLimitError) {
        res.status(402).json({
          error: err.message,
          freeTierLimitReached: true,
          kind: err.kind,
          limit: err.limit,
        });
        return;
      }
      if (err instanceof MissingByokConfigError) {
        res.status(400).json({
          error: err.message,
          missingByokFields: err.missingFields,
        });
        return;
      }
      next(err);
    }
  });

  return router;
}
