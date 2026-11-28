import type { ChunkRepository } from "../db/chunk-repository.js";
import { getTenantChunkRepository } from "../db/mongodb.js";
import { decryptSecret } from "../auth/crypto-utils.js";
import type { Project, ProjectByokStatus } from "../types/project.js";

export interface ProjectExecutionContext {
  geminiApiKey?: string | undefined;
  jinaApiKey?: string | undefined;
  chunkRepository: ChunkRepository;
}

export class MissingByokConfigError extends Error {
  constructor(public readonly missingFields: string[]) {
    super(
      `Project is missing required BYOK credentials: ${missingFields.join(", ")}. Configure them in Project Settings.`
    );
    this.name = "MissingByokConfigError";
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

/**
 * Resolve decrypted BYOK credentials and tenant ChunkRepository for a project.
 * In `environmentType=prod`, all projects (including demo projects) must have
 * their own Gemini API key, Jina API key, and MongoDB URI configured.
 */
export async function resolveProjectExecutionContext(
  project: Project,
  defaultRepository: ChunkRepository
): Promise<ProjectExecutionContext> {
  const prod = isProdEnvironment();

  const geminiApiKey = project.byok?.geminiApiKeyEncrypted
    ? decryptSecret(project.byok.geminiApiKeyEncrypted)
    : prod
      ? undefined
      : process.env.GEMINI_API_KEY?.trim();

  const jinaApiKey = project.byok?.jinaApiKeyEncrypted
    ? decryptSecret(project.byok.jinaApiKeyEncrypted)
    : prod
      ? undefined
      : process.env.JINA_API_KEY?.trim();

  const mongoDbUri = project.byok?.mongoDbUriEncrypted
    ? decryptSecret(project.byok.mongoDbUriEncrypted)
    : undefined;

  if (prod) {
    const missing: string[] = [];
    if (!geminiApiKey) missing.push("geminiApiKey");
    if (!jinaApiKey) missing.push("jinaApiKey");
    if (!mongoDbUri) missing.push("mongoDbUri");
    if (missing.length > 0) {
      throw new MissingByokConfigError(missing);
    }
  }

  const chunkRepository = mongoDbUri
    ? await getTenantChunkRepository(mongoDbUri, project.byok?.mongoDbDatabase)
    : defaultRepository;

  return {
    geminiApiKey,
    jinaApiKey,
    chunkRepository,
  };
}
