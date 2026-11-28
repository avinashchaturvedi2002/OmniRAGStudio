import { Router } from "express";
import crypto from "node:crypto";
import type { ProjectRepository } from "../db/project-repository.js";
import type { ChunkRepository } from "../db/chunk-repository.js";
import type { UserRepository } from "../db/user-repository.js";
import {
  createAuthMiddleware,
  createProjectAccessMiddleware,
  type AuthenticatedRequest,
} from "../auth/auth-middleware.js";
import { DOMAIN_PRESETS } from "../projects/domain-presets.js";
import type { Project, ProjectByokConfig, ProjectCategory } from "../types/project.js";
import { encryptSecret, decryptSecret } from "../auth/crypto-utils.js";
import { getTenantChunkRepository } from "../db/mongodb.js";
import {
  isProdEnvironment,
  sanitizeProjectForResponse,
} from "../projects/byok-context.js";

function buildByokConfig(
  input: Record<string, any> | undefined,
  existing?: ProjectByokConfig
): ProjectByokConfig | undefined {
  if (!input || typeof input !== "object") {
    return existing;
  }

  const next: ProjectByokConfig = { ...(existing || {}) };

  const applyKey = (
    raw: unknown,
    field: "geminiApiKeyEncrypted" | "jinaApiKeyEncrypted" | "mongoDbUriEncrypted",
    isMongoUri = false
  ) => {
    if (raw === undefined) return;
    if (raw === null || raw === "") {
      delete next[field];
      return;
    }
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) {
      delete next[field];
      return;
    }
    if (
      isMongoUri &&
      !trimmed.startsWith("mongodb://") &&
      !trimmed.startsWith("mongodb+srv://")
    ) {
      throw new Error(
        "mongoDbUri must start with mongodb:// or mongodb+srv://"
      );
    }
    next[field] = encryptSecret(trimmed);
  };

  applyKey(input.geminiApiKey, "geminiApiKeyEncrypted");
  applyKey(input.jinaApiKey, "jinaApiKeyEncrypted");
  applyKey(input.mongoDbUri, "mongoDbUriEncrypted", true);

  if (input.mongoDbDatabase !== undefined) {
    if (typeof input.mongoDbDatabase === "string" && input.mongoDbDatabase.trim()) {
      next.mongoDbDatabase = input.mongoDbDatabase.trim();
    } else {
      delete next.mongoDbDatabase;
    }
  }

  return next;
}

async function resolveStatsRepo(
  project: Project,
  defaultRepo: ChunkRepository
): Promise<ChunkRepository> {
  if (!project.byok?.mongoDbUriEncrypted) {
    return defaultRepo;
  }
  const uri = decryptSecret(project.byok.mongoDbUriEncrypted);
  return getTenantChunkRepository(uri, project.byok.mongoDbDatabase);
}

export function createProjectRouter(
  projectRepo: ProjectRepository,
  chunkRepo: ChunkRepository,
  userRepo: UserRepository
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(userRepo);
  const requireProjectAccess = createProjectAccessMiddleware(projectRepo);

  // Apply authentication to all project management endpoints
  router.use(requireAuth);

  // List all projects for current user
  router.get("/", async (req: AuthenticatedRequest, res, next) => {
    try {
      const projects = await projectRepo.findByUserId(req.user!.id);
      
      // Enrich with live chunk/doc counts (and strip raw/encrypted BYOK secrets)
      const enriched = await Promise.all(
        projects.map(async (p) => {
          let stats = { totalDocuments: 0, totalChunks: 0 };
          try {
            const repo = await resolveStatsRepo(p, chunkRepo);
            stats = await repo.getStats(p.id);
          } catch {
            // Tenant DB may not be reachable yet; return zeroed stats
          }
          return sanitizeProjectForResponse({
            ...p,
            stats: {
              documentCount: stats.totalDocuments,
              chunkCount: stats.totalChunks,
              totalQueries: p.stats?.totalQueries || 0,
            },
          });
        })
      );

      res.json({ count: enriched.length, projects: enriched });
    } catch (err) {
      next(err);
    }
  });

  // Create new project
  router.post("/", async (req: AuthenticatedRequest, res, next) => {
    try {
      const {
        name,
        category,
        description,
        customPrompt,
        byok,
        geminiApiKey,
        jinaApiKey,
        mongoDbUri,
        mongoDbDatabase,
      } = req.body || {};

      if (!name || typeof name !== "string") {
        res.status(400).json({ error: "Project name is required." });
        return;
      }

      const validCategories: ProjectCategory[] = ["college", "restaurant", "corporate", "custom"];
      const cat: ProjectCategory = validCategories.includes(category) ? category : "custom";
      const preset = DOMAIN_PRESETS[cat];

      const projectId = "proj_" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
      const now = new Date().toISOString();

      let byokConfig: ProjectByokConfig | undefined;
      try {
        byokConfig = buildByokConfig({
          ...(typeof byok === "object" && byok ? byok : {}),
          ...(geminiApiKey !== undefined ? { geminiApiKey } : {}),
          ...(jinaApiKey !== undefined ? { jinaApiKey } : {}),
          ...(mongoDbUri !== undefined ? { mongoDbUri } : {}),
          ...(mongoDbDatabase !== undefined ? { mongoDbDatabase } : {}),
        });
      } catch (validationErr: any) {
        res.status(400).json({ error: validationErr.message });
        return;
      }

      if (isProdEnvironment()) {
        const missing: string[] = [];
        if (!byokConfig?.geminiApiKeyEncrypted) missing.push("geminiApiKey");
        if (!byokConfig?.jinaApiKeyEncrypted) missing.push("jinaApiKey");
        if (!byokConfig?.mongoDbUriEncrypted) missing.push("mongoDbUri");
        if (missing.length > 0) {
          res.status(400).json({
            error: `Missing required BYOK credentials: ${missing.join(", ")}`,
            missingByokFields: missing,
          });
          return;
        }
      }

      const newProject: Project = {
        id: projectId,
        userId: req.user!.id,
        name: name.trim(),
        category: cat,
        description: (description && typeof description === "string" ? description.trim() : "") || preset.description,
        ingestionPrompt: (customPrompt && typeof customPrompt === "string" ? customPrompt.trim() : "") || preset.ingestionPrompt,
        aiPersona: preset.aiPersona,
        widgetConfig: {
          ...preset.widgetConfig,
          title: name.trim(),
          allowedDomains: ["*"],
        },
        credentials: {
          publicToken: "pk_live_" + crypto.randomBytes(16).toString("hex"),
          secretKey: "sk_live_" + crypto.randomBytes(24).toString("hex"),
        },
        ...(byokConfig ? { byok: byokConfig } : {}),
        stats: {
          documentCount: 0,
          chunkCount: 0,
          totalQueries: 0,
        },
        createdAt: now,
        updatedAt: now,
      };

      const created = await projectRepo.createProject(newProject);
      res.status(201).json({
        message: "Project created successfully.",
        project: sanitizeProjectForResponse(created),
      });
    } catch (err) {
      next(err);
    }
  });

  // Get project details
  router.get("/:projectId", requireProjectAccess, async (req: AuthenticatedRequest, res, next) => {
    try {
      let stats = { totalDocuments: 0, totalChunks: 0 };
      try {
        const repo = await resolveStatsRepo(req.project!, chunkRepo);
        stats = await repo.getStats(req.project!.id);
      } catch {
        // Tenant DB may not be reachable yet
      }
      res.json({
        project: sanitizeProjectForResponse({
          ...req.project!,
          stats: {
            documentCount: stats.totalDocuments,
            chunkCount: stats.totalChunks,
            totalQueries: req.project!.stats?.totalQueries || 0,
          },
        }),
      });
    } catch (err) {
      next(err);
    }
  });

  // Update project settings (AI Persona, Ingestion Prompt, Widget styling, allowed domains, BYOK)
  router.put("/:projectId", requireProjectAccess, async (req: AuthenticatedRequest, res, next) => {
    try {
      const {
        name,
        description,
        ingestionPrompt,
        aiPersona,
        widgetConfig,
        category,
        byok,
        geminiApiKey,
        jinaApiKey,
        mongoDbUri,
        mongoDbDatabase,
      } = req.body || {};
      const updateData: Partial<Project> = {};

      if (name && typeof name === "string") updateData.name = name.trim();
      if (description && typeof description === "string") updateData.description = description.trim();
      if (category && typeof category === "string") updateData.category = category as ProjectCategory;
      if (ingestionPrompt && typeof ingestionPrompt === "string") updateData.ingestionPrompt = ingestionPrompt.trim();

      if (aiPersona && typeof aiPersona === "object") {
        updateData.aiPersona = {
          ...req.project!.aiPersona,
          ...aiPersona,
        };
      }

      if (widgetConfig && typeof widgetConfig === "object") {
        updateData.widgetConfig = {
          ...req.project!.widgetConfig,
          ...widgetConfig,
        };
      }

      if (
        byok !== undefined ||
        geminiApiKey !== undefined ||
        jinaApiKey !== undefined ||
        mongoDbUri !== undefined ||
        mongoDbDatabase !== undefined
      ) {
        try {
          updateData.byok = buildByokConfig(
            {
              ...(typeof byok === "object" && byok ? byok : {}),
              ...(geminiApiKey !== undefined ? { geminiApiKey } : {}),
              ...(jinaApiKey !== undefined ? { jinaApiKey } : {}),
              ...(mongoDbUri !== undefined ? { mongoDbUri } : {}),
              ...(mongoDbDatabase !== undefined ? { mongoDbDatabase } : {}),
            },
            req.project!.byok
          );
        } catch (validationErr: any) {
          res.status(400).json({ error: validationErr.message });
          return;
        }
      }

      await projectRepo.updateProject(req.project!.id, updateData);
      const updated = await projectRepo.findById(req.project!.id);

      res.json({
        message: "Project updated successfully.",
        project: updated ? sanitizeProjectForResponse(updated) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Dedicated BYOK credentials update endpoint
  router.put("/:projectId/byok", requireProjectAccess, async (req: AuthenticatedRequest, res, next) => {
    try {
      let nextByok: ProjectByokConfig | undefined;
      try {
        nextByok = buildByokConfig(req.body || {}, req.project!.byok);
      } catch (validationErr: any) {
        res.status(400).json({ error: validationErr.message });
        return;
      }

      if (isProdEnvironment()) {
        const missing: string[] = [];
        if (!nextByok?.geminiApiKeyEncrypted) missing.push("geminiApiKey");
        if (!nextByok?.jinaApiKeyEncrypted) missing.push("jinaApiKey");
        if (!nextByok?.mongoDbUriEncrypted) missing.push("mongoDbUri");
        if (missing.length > 0) {
          res.status(400).json({
            error: `Missing required BYOK credentials: ${missing.join(", ")}`,
            missingByokFields: missing,
          });
          return;
        }
      }

      await projectRepo.updateProject(req.project!.id, { byok: nextByok });
      const updated = await projectRepo.findById(req.project!.id);

      res.json({
        message: "BYOK credentials saved securely.",
        project: updated ? sanitizeProjectForResponse(updated) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // Delete project and all associated documents & vector chunks
  router.delete("/:projectId", requireProjectAccess, async (req: AuthenticatedRequest, res, next) => {
    try {
      const projectId = req.project!.id;
      let purgeStats = { deletedChunks: 0, deletedDocuments: 0 };
      try {
        const repo = await resolveStatsRepo(req.project!, chunkRepo);
        purgeStats = await repo.deleteProjectData(projectId);
      } catch {
        // Proceed with deleting project record even if tenant DB is unreachable
      }
      await projectRepo.deleteProject(projectId);

      res.json({
        message: "Project and all associated knowledge base vectors deleted successfully.",
        projectId,
        ...purgeStats,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
