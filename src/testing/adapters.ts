/** Real database fixtures use Better Auth migrations and its generated ORM schemas. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { mongodbAdapter } from "@better-auth/mongo-adapter";
import { generateDrizzleSchema } from "auth/api";
import { getMigrations } from "better-auth/db/migration";
import type { Db } from "mongodb";
import { MongoClient } from "mongodb";
import { createPool } from "mysql2/promise";
import pg from "pg";
import { prismaLane } from "./adapter-prisma";
import type { AdapterAuth, AdapterLane } from "./adapter-resources";
import {
  generatedDirectory,
  mysqlDatabase,
  postgresDatabase,
  uniqueName,
  wrap,
} from "./adapter-resources";
import { baseOptions } from "./auth";

export type { AdapterAuth, AdapterLane } from "./adapter-resources";

/** A second Better Auth instance sharing the first instance's owned database. */
export function attach(harness: AdapterAuth): Promise<AdapterAuth> {
  return wrap(harness.options, async () => undefined);
}

function postgresLane(url: string): AdapterLane {
  return {
    name: "PostgreSQL (Kysely)",
    ids: ["serial", "uuid"],
    transactions: true,
    async create(pluginOptions = {}, authOptions = {}) {
      const database = await postgresDatabase(url);
      const pool = new pg.Pool({ connectionString: database.url, max: 10 });
      const close = async () => {
        try {
          await pool.end();
        } finally {
          await database.drop();
        }
      };
      try {
        const options = {
          ...baseOptions(pluginOptions, authOptions),
          database: pool,
        };
        await (await getMigrations(options)).runMigrations();
        return await wrap(options, close);
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

function mysqlLane(url: string): AdapterLane {
  return {
    name: "MySQL (Kysely)",
    ids: ["serial"],
    transactions: true,
    async create(pluginOptions = {}, authOptions = {}) {
      const database = await mysqlDatabase(url);
      // Match Better Auth's documented UTC timezone setting.
      const pool = createPool({
        uri: database.url,
        timezone: "Z",
        connectionLimit: 10,
      });
      const close = async () => {
        try {
          await pool.end();
        } finally {
          await database.drop();
        }
      };
      try {
        const options = {
          ...baseOptions(pluginOptions, authOptions),
          database: pool,
        };
        await (await getMigrations(options)).runMigrations();
        return await wrap(options, close);
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

/**
 * Better Auth's MongoDB adapter builds its indexes in the background. A build
 * that commits during a transaction aborts it ("catalog changes"), and until
 * then user.email is not unique. Returns a wait for the builds started on `db`.
 */
function trackIndexBuilds(db: Db) {
  const builds: Promise<string>[] = [];
  const getCollection = db.collection.bind(db);
  db.collection = ((...args: Parameters<Db["collection"]>) => {
    const collection = getCollection(...args);
    const createIndex = collection.createIndex.bind(collection);
    collection.createIndex = ((...index: Parameters<typeof createIndex>) => {
      const build = createIndex(...index);
      builds.push(build);
      return build;
    }) as typeof createIndex;
    return collection;
  }) as Db["collection"];
  return () => Promise.all(builds);
}

function mongoLane(url: string): AdapterLane {
  return {
    name: "MongoDB",
    ids: ["default"],
    transactions: true,
    async create(pluginOptions = {}, authOptions = {}) {
      const client = new MongoClient(url);
      try {
        await client.connect();
      } catch (error) {
        await client.close();
        throw error;
      }
      const db = client.db(uniqueName());
      const indexesBuilt = trackIndexBuilds(db);
      const close = async () => {
        try {
          await db.dropDatabase();
        } finally {
          await client.close();
        }
      };
      try {
        const options = {
          ...baseOptions(pluginOptions, authOptions),
          database: mongodbAdapter(db, { client }),
        };
        const harness = await wrap(options, close);
        await indexesBuilt();
        return harness;
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

function drizzleLane(url: string): AdapterLane {
  return {
    name: "Drizzle (PostgreSQL)",
    ids: ["serial"],
    transactions: false,
    async create(pluginOptions = {}, authOptions = {}) {
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const { pushSchema } = await import("drizzle-kit/api");
      const database = await postgresDatabase(url);
      const pool = new pg.Pool({ connectionString: database.url, max: 10 });
      const close = async () => {
        try {
          await pool.end();
        } finally {
          await database.drop();
        }
      };
      try {
        const plain = baseOptions(pluginOptions, authOptions);
        const generated = await generateDrizzleSchema({
          adapter: drizzleAdapter({}, { provider: "pg" })(plain),
          options: plain,
          file: "schema.ts",
        });
        const file = join(generatedDirectory(), `${uniqueName()}.drizzle.ts`);
        writeFileSync(file, generated.code!);
        const schema = await import(pathToFileURL(file).href);
        const db = drizzle(pool, { schema });
        const { apply } = await pushSchema(schema, db as any);
        await apply();
        return await wrap(
          {
            ...plain,
            database: drizzleAdapter(db, { provider: "pg", schema }),
          },
          close
        );
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

/** The adapters of every database whose URL is set; at least one must be. */
export function adapterLanes(): AdapterLane[] {
  const {
    BAT_TEST_POSTGRES_URL: postgres,
    BAT_TEST_MYSQL_URL: mysql,
    BAT_TEST_MONGODB_URL: mongodb,
  } = process.env;
  const lanes = [
    ...(postgres
      ? [postgresLane(postgres), drizzleLane(postgres), prismaLane(postgres)]
      : []),
    ...(mysql ? [mysqlLane(mysql)] : []),
    ...(mongodb ? [mongoLane(mongodb)] : []),
  ];
  if (lanes.length === 0) {
    throw new Error(
      "No test database: run `npm run test:adapters`, or set BAT_TEST_POSTGRES_URL, BAT_TEST_MYSQL_URL or BAT_TEST_MONGODB_URL to a throwaway server."
    );
  }
  return lanes;
}
