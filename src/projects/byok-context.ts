import type { ChunkRepository } from "../db/chunk-repository.js";
import { getTenantChunkRepository } from "../db/mongodb.js";
import { decryptSecret } from "../auth/crypto-utils.js";
import type { Project, ProjectByokStatus } from "../types/project.js";

// ---------------------------------------------------------------------------
// Free-tier limits (server-funded shared keys)
// ---------------------------------------------------------------------------
export const FREE_DOC_LIMIT = Number(process.env.FREE_DOC_LIMIT ?? 3);
export const FREE_QUERY_LIMIT = Number(process.env.FREE_QUERY_LIMIT ?? 50);

export interface ProjectExecutionContext {
  geminiApiKey?: string | undefined;
  jinaApiKey?: string | undefined;
  chunkRepository: ChunkRepository;
  /** true when this request is running on shared server keys (free tier) */
  isFreeTier: boolean;
}

export class MissingByokConfigError extends Error {
  constructor(public readonly missingFields: string[]) {
    super(
      `Project is missing required BYOK credentials: ${missingFields.join(", ")}. Configure them in Project Settings.`
    );
    this.name = "MissingByokConfigError";
  }
}

export class FreeTierLimitError extends Error {
  constructor(
    public readonly kind: "docs" | "queries",
    public readonly limit: number
  ) {
    const resource = kind === "docs" ? "document uploads" : "chat queries";
    super(
      `Free-tier limit reached: ${limit} ${resource} used on shared keys. ` +
      `Add your own API keys in Project Settings → BYOK to continue without limits.`
    );
    this.name = "FreeTierLimitError";
  }
}

export function isProdEnvironment(): boolean {
  return (process.env.environmentType || "").trim().toLowerCase() === "prod";
}

export function getProjectByokStatus(project: Project): ProjectByokStatus {
  return {
    hasGeminiApiKey: Boolean(project.byok?.geminiApiKeyEncrypted),
    hasJinaApiKey: Boolean(project.byok?.jinaApiKeyEncrypted),
    hasMongoDbUri: Boolean(project.byok?.mongoDbUriEncrypted),
    mongoDbDatabase: project.byok?.mongoDbDatabase,
  };
}

export function sanitizeProjectForResponse(
  project: Project
): Omit<Project, "byok"> & { byokStatus: ProjectByokStatus } {
  const { byok: _byok, ...rest } = project;
  return {
    ...rest,
    byokStatus: getProjectByokStatus(project),
  };
}

/** Returns true when the project has all three BYOK keys configured */
function hasFullByok(project: Project): boolean {
  return Boolean(
    project.byok?.geminiApiKeyEncrypted &&
    project.byok?.jinaApiKeyEncrypted &&
    project.byok?.mongoDbUriEncrypted
  );
}

/**
 * Resolve decrypted credentials and tenant ChunkRepository for a project.
 *
 * Priority ladder:
 *   1. Project BYOK keys (full — no limits applied)
 *   2. Server shared keys (free tier — quota enforced per project)
 *
 * Pass `operation` to gate quota before it is consumed:
 *   - "ingest"  → checks FREE_DOC_LIMIT
 *   - "query"   → checks FREE_QUERY_LIMIT
 *   - undefined → no quota check (e.g. listing documents)
 */
export async function resolveProjectExecutionContext(
  project: Project,
  defaultRepository: ChunkRepository,
  operation?: "ingest" | "query"
): Promise<ProjectExecutionContext> {
  // ── Path 1: project has its own BYOK keys ─────────────────────────────────
  if (hasFullByok(project)) {
    const geminiApiKey = decryptSecret(project.byok!.geminiApiKeyEncrypted!);
    const jinaApiKey   = decryptSecret(project.byok!.jinaApiKeyEncrypted!);
    const mongoDbUri   = decryptSecret(project.byok!.mongoDbUriEncrypted!);
    const chunkRepository = await getTenantChunkRepository(
      mongoDbUri,
      project.byok!.mongoDbDatabase
    );
    return { geminiApiKey, jinaApiKey, chunkRepository, isFreeTier: false };
  }

  // ── Path 2: fall back to server shared keys (free tier) ───────────────────
  const serverGeminiKey = process.env.GEMINI_API_KEY?.trim();
  const serverJinaKey   = process.env.JINA_API_KEY?.trim();

  if (!serverGeminiKey || !serverJinaKey) {
    // Server is not configured for shared-key free tier — BYOK is mandatory
    const missing: string[] = [];
    if (!project.byok?.geminiApiKeyEncrypted) missing.push("geminiApiKey");
    if (!project.byok?.jinaApiKeyEncrypted)   missing.push("jinaApiKey");
    if (!project.byok?.mongoDbUriEncrypted)   missing.push("mongoDbUri");
    throw new MissingByokConfigError(missing);
  }

  // Enforce quota before consuming the shared resource
  if (operation === "ingest") {
    const used = project.freeQuota?.docsUploaded ?? 0;
    if (used >= FREE_DOC_LIMIT) {
      throw new FreeTierLimitError("docs", FREE_DOC_LIMIT);
    }
  }
  if (operation === "query") {
    const used = project.freeQuota?.queriesUsed ?? 0;
    if (used >= FREE_QUERY_LIMIT) {
      throw new FreeTierLimitError("queries", FREE_QUERY_LIMIT);
    }
  }

  return {
    geminiApiKey: serverGeminiKey,
    jinaApiKey:   serverJinaKey,
    chunkRepository: defaultRepository,   // shared server DB for free tier
    isFreeTier: true,
  };
}
