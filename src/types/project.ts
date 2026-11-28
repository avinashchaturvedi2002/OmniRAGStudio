export type ProjectCategory = "college" | "restaurant" | "corporate" | "custom";

export interface ProjectAiPersona {
  systemPrompt: string;
  tone: "professional" | "friendly" | "concise" | "formal";
  temperature: number;
  fallbackMessage: string;
}

export interface ProjectWidgetConfig {
  title: string;
  subtitle?: string | undefined;
  primaryColor: string;
  welcomeMessage: string;
  suggestedQuestions: string[];
  allowedDomains: string[];
}

export interface ProjectCredentials {
  publicToken: string;
  secretKey: string;
}

export interface ProjectStats {
  documentCount: number;
  chunkCount: number;
  totalQueries: number;
}

/** Free-tier usage counters — only used when project has no BYOK keys */
export interface ProjectFreeQuota {
  docsUploaded: number;    // lifetime documents ingested on shared keys
  queriesUsed: number;     // lifetime chat queries answered on shared keys
}

export interface ProjectByokConfig {
  geminiApiKeyEncrypted?: string | undefined;
  jinaApiKeyEncrypted?: string | undefined;
  mongoDbUriEncrypted?: string | undefined;
  mongoDbDatabase?: string | undefined;
}

export interface ProjectByokStatus {
  hasGeminiApiKey: boolean;
  hasJinaApiKey: boolean;
  hasMongoDbUri: boolean;
  mongoDbDatabase?: string | undefined;
}

export interface Project {
  id: string;
  userId: string;
  name: string;
  category: ProjectCategory;
  description: string;
  ingestionPrompt: string;
  aiPersona: ProjectAiPersona;
  widgetConfig: ProjectWidgetConfig;
  credentials: ProjectCredentials;
  byok?: ProjectByokConfig | undefined;
  stats?: ProjectStats | undefined;
  freeQuota?: ProjectFreeQuota | undefined;
  createdAt: string;
  updatedAt: string;
}
