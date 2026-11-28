import { Router } from "express";
import multer from "multer";
import path from "node:path";
import type { IngestionService } from "../ingestion/ingestion-service.js";
import type { ChunkRepository } from "../db/chunk-repository.js";
import type { ProjectRepository } from "../db/project-repository.js";
import type { UserRepository } from "../db/user-repository.js";
import {
  createAuthMiddleware,
  createProjectAccessMiddleware,
  type AuthenticatedRequest,
} from "../auth/auth-middleware.js";
import {
  MissingByokConfigError,
  FreeTierLimitError,
  resolveProjectExecutionContext,
} from "../projects/byok-context.js";
import { createRateLimiter } from "../middleware/rate-limit.js";

const allowedExtensions = new Set([
  ".pdf",
  ".docx",
  ".pptx",
  ".xlsx",
  ".xls",
  ".html",
  ".htm",
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".json",
  ".xml",
  ".epub",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

const maxUploadSizeMb = Math.max(
  1,
  Number(process.env.MAX_UPLOAD_SIZE_MB || 10)
);
const maxUploadSizeBytes = maxUploadSizeMb * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: maxUploadSizeBytes,
    files: 1,
  },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (!allowedExtensions.has(extension)) {
      return callback(
        new Error(
          `Unsupported file type: ${extension}. Allowed: ${Array.from(allowedExtensions).join(", ")}`
        )
      );
    }
    callback(null, true);
  },
});

export function createProjectIngestionRouter(
  ingestionService: IngestionService,
  chunkRepo: ChunkRepository,
  projectRepo: ProjectRepository,
  userRepo: UserRepository
): Router {
  const router = Router();
  const requireAuth = createAuthMiddleware(userRepo);
  const requireProjectAccess = createProjectAccessMiddleware(projectRepo);

  const ingestLimiter = createRateLimiter({
    keyPrefix: "project-ingest",
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS || 60_000),
    max: Number(process.env.RATE_LIMIT_INGEST_MAX || 5),
    keyGenerator: (req) => {
      const authReq = req as AuthenticatedRequest;
      return authReq.user?.id || req.ip || "unknown";
    },
    message: "Upload rate limit exceeded. Please wait a minute before uploading more documents.",
  });

  router.use(requireAuth);

  // 1. Upload & Ingest a Document into this Project (using dynamic project domain prompt)
  router.post(
    "/:projectId/documents",
    requireProjectAccess,
    ingestLimiter,
    upload.single("file"),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const file = req.file;
        if (!file) {
          res.status(400).json({ error: "Please upload a file using the 'file' field." });
          return;
        }

        const project = req.project!;
        const executionContext = await resolveProjectExecutionContext(
          project,
          chunkRepo,
          "ingest"   // gate & enforce free-tier doc quota
        );
        const strategy = req.body.strategy as any;
        const category = (req.body.category as string) || project.category;
        const title = req.body.title as string | undefined;

        // Use the project's dynamic domain transcription prompt
        const prompt = (req.body.prompt as string) || project.ingestionPrompt;

        const result = await ingestionService.ingest(file, project.id, {
          projectId: project.id,
          userId: req.user!.id,
          strategy,
          category,
          title,
          prompt,
          geminiApiKey: executionContext.geminiApiKey,
          jinaApiKey: executionContext.jinaApiKey,
          repository: executionContext.chunkRepository,
        });

        // If running on shared free-tier keys, increment the doc quota counter
        if (executionContext.isFreeTier) {
          projectRepo.updateProject(project.id, {
            freeQuota: {
              docsUploaded: (project.freeQuota?.docsUploaded ?? 0) + 1,
              queriesUsed: project.freeQuota?.queriesUsed ?? 0,
            },
          }).catch(() => {});
        }

        res.status(201).json({
          message: "Document ingested successfully into project.",
          ...result,
          freeTier: executionContext.isFreeTier
            ? {
                docsUploaded: (project.freeQuota?.docsUploaded ?? 0) + 1,
                docsLimit: Number(process.env.FREE_DOC_LIMIT ?? 3),
              }
            : undefined,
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
    }
  );

  // 2. Preview conversion using this project's dynamic prompt without saving to DB
  router.post(
    "/:projectId/preview",
    requireProjectAccess,
    ingestLimiter,
    upload.single("file"),
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const file = req.file;
        if (!file) {
          res.status(400).json({ error: "Please upload a file using the 'file' field." });
          return;
        }

        const project = req.project!;
        const executionContext = await resolveProjectExecutionContext(
          project,
          chunkRepo,
          "ingest"   // gate & enforce free-tier doc quota
        );
        const strategy = req.body.strategy as any;
        const category = (req.body.category as string) || project.category;
        const title = req.body.title as string | undefined;
        const prompt = (req.body.prompt as string) || project.ingestionPrompt;

        const result = await ingestionService.preview(file, project.id, {
          projectId: project.id,
          userId: req.user!.id,
          strategy,
          category,
          title,
          prompt,
          geminiApiKey: executionContext.geminiApiKey,
          jinaApiKey: executionContext.jinaApiKey,
          repository: executionContext.chunkRepository,
        });

        res.status(200).json({
          message: "Notice parsed and preview generated.",
          ...result,
        });
      } catch (err) {
        if (err instanceof MissingByokConfigError) {
          res.status(400).json({
            error: err.message,
            missingByokFields: err.missingFields,
          });
          return;
        }
        next(err);
      }
    }
  );

  // 3. List all documents in this project
  router.get(
    "/:projectId/documents",
    requireProjectAccess,
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const executionContext = await resolveProjectExecutionContext(
          req.project!,
          chunkRepo
        );
        const docs = await executionContext.chunkRepository.getDocuments(
          undefined,
          req.project!.id
        );
        res.json({
          projectId: req.project!.id,
          count: docs.length,
          documents: docs,
        });
      } catch (err) {
        if (err instanceof MissingByokConfigError) {
          res.status(400).json({
            error: err.message,
            missingByokFields: err.missingFields,
          });
          return;
        }
        next(err);
      }
    }
  );

  // 4. Get chunks for a specific document inside this project
  router.get(
    "/:projectId/documents/:documentId/chunks",
    requireProjectAccess,
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const rawDocId = req.params.documentId;
        const documentId = Array.isArray(rawDocId) ? rawDocId[0] : rawDocId;
        if (!documentId) {
          res.status(400).json({ error: "documentId is required." });
          return;
        }

        const executionContext = await resolveProjectExecutionContext(
          req.project!,
          chunkRepo
        );
        const chunks = await executionContext.chunkRepository.getChunksByDocumentId(
          documentId,
          req.project!.id
        );
        res.json({
          documentId,
          projectId: req.project!.id,
          count: chunks.length,
          chunks: chunks.map((c) => ({
            id: c.id,
            chunkIndex: c.metadata.chunkIndex,
            headingPath: c.metadata.headingPath,
            source: c.metadata.source,
            content: c.content,
            embedText: c.embedText,
            contentHash: c.contentHash,
            hasEmbedding: Array.isArray(c.embedding) && c.embedding.length > 0,
            embeddingDim: c.embedding?.length || 0,
          })),
        });
      } catch (err) {
        if (err instanceof MissingByokConfigError) {
          res.status(400).json({
            error: err.message,
            missingByokFields: err.missingFields,
          });
          return;
        }
        next(err);
      }
    }
  );

  // 5. Delete document & chunks from this project
  router.delete(
    "/:projectId/documents/:documentId",
    requireProjectAccess,
    async (req: AuthenticatedRequest, res, next) => {
      try {
        const rawDocId = req.params.documentId;
        const documentId = Array.isArray(rawDocId) ? rawDocId[0] : rawDocId;
        if (!documentId) {
          res.status(400).json({ error: "documentId is required." });
          return;
        }

        const executionContext = await resolveProjectExecutionContext(
          req.project!,
          chunkRepo
        );
        const result = await executionContext.chunkRepository.deleteDocument(
          documentId,
          req.project!.id
        );
        res.json({
          message: "Document deleted successfully.",
          projectId: req.project!.id,
          documentId,
          ...result,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
