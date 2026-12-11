import { openDb, newId, now, type Db } from "@/lib/db";
import type { Actor } from "@/lib/auth";
import { createReport } from "@/lib/services/reports";
import { localToday } from "@/lib/text";

export function setup() {
  const db = openDb(":memory:");
  const user = (name: string, role: Actor["role"] = "student"): Actor => {
    const id = newId();
    db.prepare("INSERT INTO users VALUES (?,?,?,?,?,?)").run(id, `${name}@example.test`, "x", name, role, now());
    return { id, role, display_name: name };
  };
  return { db, finder: user("finder"), a: user("a"), b: user("b"), stranger: user("stranger"), admin: user("admin", "admin") };
}

export const headphones = (type: "lost" | "found", over: object = {}) => ({
  type, category: "headphones", color: "black", location: "library",
  date: localToday(), description: "אוזניות שחורות", ...over,
});

export function report(db: Db, actor: Actor, type: "lost" | "found", over: object = {}) {
  return createReport(db, actor, headphones(type, over));
}
