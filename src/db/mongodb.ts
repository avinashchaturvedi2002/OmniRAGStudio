import { MongoClient, type Db } from "mongodb";
import { ChunkRepository } from "./chunk-repository.js";
import type { EmbeddedChunk } from "../types/chunk.js";
import type { DocumentRecord } from "../types/document.js";

let cachedDb: Db | null = null;
let client: MongoClient | null = null;

interface TenantDbEntry {
  client: MongoClient;
  db: Db;
  lastUsedAt: number;
}

const MAX_TENANT_CLIENTS = 20;
const tenantClients = new Map<string, TenantDbEntry>();

export async function getDatabase(): Promise<Db> {
  if (cachedDb) {
    return cachedDb;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error("MONGODB_URI environment variable is not defined in .env");
  }

  const dbName = process.env.MONGODB_DATABASE || "rag_engine";

  try {
    client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
    });
    await client.connect();
    console.log(`Connected to MongoDB Atlas: database "${dbName}"`);
    cachedDb = client.db(dbName);
    return cachedDb;
  } catch (error: any) {
    console.warn(`MongoDB Atlas connection warning: ${error.message}`);
    throw error;
  }
}

/**
 * Get a bounded, pooled ChunkRepository for a tenant's BYOK MongoDB URI.
 */
export async function getTenantChunkRepository(
  mongoUri: string,
  dbName: string = process.env.MONGODB_DATABASE || "rag_engine"
): Promise<ChunkRepository> {
  const cacheKey = `${mongoUri}::${dbName}`;
  const existing = tenantClients.get(cacheKey);

  if (existing) {
    existing.lastUsedAt = Date.now();
    return new ChunkRepository(
      existing.db.collection<EmbeddedChunk>("chunks"),
      existing.db.collection<DocumentRecord>("documents")
    );
  }

  if (tenantClients.size >= MAX_TENANT_CLIENTS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, v] of tenantClients.entries()) {
      if (v.lastUsedAt < oldestTime) {
        oldestTime = v.lastUsedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) {
      const evicted = tenantClients.get(oldestKey);
      tenantClients.delete(oldestKey);
      evicted?.client.close().catch(() => {});
    }
  }

  const tenantClient = new MongoClient(mongoUri, {
    maxPoolSize: 3,
    minPoolSize: 0,
    serverSelectionTimeoutMS: 8000,
    connectTimeoutMS: 8000,
  });
  await tenantClient.connect();
  const db = tenantClient.db(dbName);

  tenantClients.set(cacheKey, {
    client: tenantClient,
    db,
    lastUsedAt: Date.now(),
  });

  return new ChunkRepository(
    db.collection<EmbeddedChunk>("chunks"),
    db.collection<DocumentRecord>("documents")
  );
}
