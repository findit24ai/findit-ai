import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { SCHEMA } from "./schema";

export type Db = Database.Database;

export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA);
  return db;
}

/** פרופיל נפרד לכל שימוש (app / demo / e2e), כדי שאיפוס הדגמה לא ייגע בנתונים אחרים. */
export function dataPaths(profile = process.env.FINDIT_PROFILE ?? "app") {
  if (!/^[a-z0-9]+$/.test(profile)) throw new Error("שם פרופיל לא תקין");
  const dir = path.join(/*turbopackIgnore: true*/ process.cwd(), "data");
  return { db: path.join(dir, `${profile}.db`), photos: path.join(dir, `${profile}-photos`) };
}

const holder = globalThis as unknown as { finditDb?: Db };
export function getDb(): Db {
  return (holder.finditDb ??= openDb(dataPaths().db));
}

export const newId = () => randomUUID();
export const now = () => new Date().toISOString();

/** טרנזקציית כתיבה שנועלת מראש, כדי שבדיקה ועדכון יתבצעו כיחידה אחת. */
export function write<T>(db: Db, fn: () => T): T {
  return db.inTransaction ? fn() : db.transaction(fn).immediate();
}
