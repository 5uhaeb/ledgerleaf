import { m as migrate } from "./assets/db-BTP46P2I.js";
import "node:fs/promises";
import "node:path";
import "drizzle-orm/node-postgres";
import "drizzle-orm";
import "pg";
await migrate();
