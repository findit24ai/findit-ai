// מאפס אך ורק את data/demo.db ואת data/demo-photos. נתוני app אינם מושפעים.
import fs from "node:fs";
import { register } from "@/lib/auth";
import { dataPaths, openDb, write } from "@/lib/db";
import * as claims from "@/lib/services/claims";
import { createReport, matchesFor, rateMatch } from "@/lib/services/reports";
import { localToday } from "@/lib/text";

const TABLES = ["status_events", "ratings", "notifications", "messages", "claims", "matches", "report_photos", "reports", "sessions", "users"];

async function main() {
  const paths = dataPaths("demo");
  const db = openDb(paths.db);
  write(db, () => TABLES.forEach((t) => db.exec(`DELETE FROM ${t}`)));
  fs.rmSync(paths.photos, { recursive: true, force: true });

  const password = "demo1234";
  const user = (name: string, display_name: string, role: "student" | "admin" = "student") =>
    register(db, { email: `${name}@demo.example`, password, display_name }, role);
  const finder = await user("finder", "נועם (מוצא)");
  const claimant1 = await user("claimant1", "דנה (תובעת 1)");
  const claimant2 = await user("claimant2", "יובל (תובע 2)");
  const admin = await user("admin", "אחראי אבידות", "admin");

  const day = (ago: number) => localToday(new Date(Date.now() - ago * 86_400_000));
  const add = (who: typeof finder, type: string, category: string, color: string, location: string, ago: number, description: string) =>
    createReport(db, who, { type, category, color, location, description, date: day(ago) });

  // מחזור שהושלם, כדי שמסך המדדים לא יהיה ריק
  const bottle = add(claimant1, "lost", "bottle", "green", "gym", 3, "בקבוק מתכת ירוק");
  const bottleFound = add(finder, "found", "bottle", "green", "gym", 3, "בקבוק ירוק ממתכת");
  rateMatch(db, claimant1, matchesFor(db, claimant1, bottle.id)[0].id, true);
  const done = claims.createClaim(db, claimant1, bottleFound.id, bottle.id, "מדבקה של הר בתחתית");
  claims.approveClaim(db, finder, done.id);
  claims.sendMessage(db, claimant1, done.id, "אפשר להיפגש ליד הקפיטריה ב-12?");
  claims.markHanded(db, finder, done.id);
  claims.confirmReceived(db, claimant1, done.id);
  claims.rateClaim(db, claimant1, done.id, 5);

  // שני מאבדים של חפץ דומה; בהדגמה המוצא מדווח על האוזניות
  add(claimant1, "lost", "headphones", "black", "library", 1, "אוזניות שחורות");
  add(claimant2, "lost", "headphones", "black", "library", 1, "אוזניות שחורות עם כבל");
  add(claimant2, "lost", "keys", "silver", "cafeteria", 2, "צרור מפתחות");
  add(finder, "found", "wallet", "black", "library", 1, "ארנק שחור");
  add(finder, "found", "glasses", "brown", "auditorium", 4, "משקפי שמש");

  db.close();
  console.log(`ההדגמה אופסה. סיסמה לכולם: ${password}`);
  console.log(["finder", "claimant1", "claimant2", "admin"].map((n) => `  ${n}@demo.example`).join("\n"));
  void admin;
}

main();
