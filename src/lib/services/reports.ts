import { z } from "zod";
import type { Actor } from "@/lib/auth";
import {
  CATEGORIES, COLORS, LOCATIONS, ids,
  type CategoryId, type ColorId, type LocationId, type ReportStatus, type ReportType,
} from "@/lib/constants";
import { newId, now, write, type Db } from "@/lib/db";
import { AppError, NotFound } from "@/lib/errors";
import { MATCH_THRESHOLD, matchScore } from "@/lib/matching/score";
import { localToday } from "@/lib/text";
import { notify } from "./notifications";

export type Report = {
  id: string;
  owner_id: string;
  type: ReportType;
  category: CategoryId;
  color: ColorId;
  description: string;
  location: LocationId;
  date: string;
  status: ReportStatus;
  created_at: string;
  updated_at: string;
};

export type Match = {
  id: string; lost_id: string; found_id: string; score: number; relevant: number | null;
};

const reportInput = z.object({
  type: z.enum(["lost", "found"], "יש לבחור אם החפץ אבד או נמצא"),
  category: z.enum(ids(CATEGORIES), "יש לבחור סוג חפץ"),
  color: z.enum(ids(COLORS), "יש לבחור צבע"),
  location: z.enum(ids(LOCATIONS), "יש לבחור מיקום"),
  description: z.string().trim().min(3, "התיאור קצר מדי").max(500, "התיאור ארוך מדי"),
  date: z.iso.date("יש לבחור תאריך תקין").refine((d) => d <= localToday(), "התאריך לא יכול להיות בעתיד"),
});

export function parseReport(input: unknown) {
  const parsed = reportInput.safeParse(input);
  if (!parsed.success) throw new AppError(parsed.error.issues[0].message);
  return parsed.data;
}

export function findReport(db: Db, id: string): Report {
  const report = db.prepare("SELECT * FROM reports WHERE id = ?").get(id) as Report | undefined;
  if (!report) throw new NotFound();
  return report;
}

const TRANSITIONS: Record<ReportStatus, ReportStatus[]> = {
  open: ["verifying", "cancelled"],
  verifying: ["open", "coordinating", "suspended"],
  coordinating: ["returned", "open"],
  suspended: ["open", "coordinating"],
  returned: [],
  cancelled: [],
};

/** הדרך היחידה לשנות סטטוס דיווח. לשימוש שכבת השירותים בלבד. */
export function setStatus(db: Db, id: string, to: ReportStatus) {
  const { status: from } = findReport(db, id);
  if (from === to) return;
  if (!TRANSITIONS[from].includes(to)) throw new AppError("הפעולה אינה אפשרית בסטטוס הנוכחי");
  const at = now();
  db.prepare("UPDATE reports SET status = ?, updated_at = ? WHERE id = ?").run(to, at, id);
  db.prepare("INSERT INTO status_events VALUES (?,?,?,?,?)").run(newId(), id, from, to, at);
  if (to === "open") refreshMatches(db, findReport(db, id));
}

export function createReport(db: Db, actor: Actor, input: unknown): Report {
  const r = parseReport(input);
  return write(db, () => {
    const id = newId();
    const at = now();
    db.prepare(
      `INSERT INTO reports (id,owner_id,type,category,color,description,location,date,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,'open',?,?)`,
    ).run(id, actor.id, r.type, r.category, r.color, r.description, r.location, r.date, at, at);
    db.prepare("INSERT INTO status_events VALUES (?,?,NULL,'open',?)").run(newId(), id, at);
    const report = findReport(db, id);
    refreshMatches(db, report);
    return report;
  });
}

export function updateReport(db: Db, actor: Actor, id: string, input: unknown): Report {
  return write(db, () => {
    const current = ownOpenReport(db, actor, id);
    const r = parseReport({ ...(input as object), type: current.type });
    db.prepare(
      "UPDATE reports SET category=?, color=?, description=?, location=?, date=?, updated_at=? WHERE id=?",
    ).run(r.category, r.color, r.description, r.location, r.date, now(), id);
    const report = findReport(db, id);
    refreshMatches(db, report);
    return report;
  });
}

export function cancelReport(db: Db, actor: Actor, id: string) {
  write(db, () => {
    ownOpenReport(db, actor, id);
    setStatus(db, id, "cancelled");
  });
}

export function ownOpenReport(db: Db, actor: Actor, id: string) {
  const report = findReport(db, id);
  if (report.owner_id !== actor.id) throw new NotFound();
  if (report.status !== "open") throw new AppError("ניתן לשנות רק דיווח פתוח");
  return report;
}

function refreshMatches(db: Db, report: Report) {
  const opposite: ReportType = report.type === "lost" ? "found" : "lost";
  const mine = report.type === "lost" ? "lost_id" : "found_id";
  db.prepare(`UPDATE matches SET active = 0 WHERE ${mine} = ?`).run(report.id);
  const candidates = db
    .prepare("SELECT * FROM reports WHERE type=? AND status='open' AND category=? AND owner_id<>?")
    .all(opposite, report.category, report.owner_id) as Report[];

  for (const other of candidates) {
    const [lost, found] = report.type === "lost" ? [report, other] : [other, report];
    const score = matchScore(lost, found);
    if (score < MATCH_THRESHOLD) continue;
    const updated = db
      .prepare("UPDATE matches SET active=1, score=? WHERE lost_id=? AND found_id=?")
      .run(score, lost.id, found.id);
    if (updated.changes) continue; // התראה נשלחת פעם אחת לכל זוג
    db.prepare(
      "INSERT INTO matches (id,lost_id,found_id,score,created_at) VALUES (?,?,?,?,?)",
    ).run(newId(), lost.id, found.id, score, now());
    notify(
      db, lost.owner_id,
      "נמצא פריט שעשוי להתאים לחפץ שאיבדת. אפשר לצפות בפרטים ולהמשיך לתהליך האימות.",
      `/reports/${found.id}?lost=${lost.id}`,
    );
  }
}

export type Filters = {
  q?: string; type?: string; category?: string; color?: string; location?: string; from?: string; to?: string;
};

export function searchReports(db: Db, _actor: Actor, f: Filters, limit = 60): Report[] {
  const where = ["status IN ('open','verifying')"];
  const args: string[] = [];
  for (const key of ["type", "category", "color", "location"] as const) {
    if (f[key]) { where.push(`${key} = ?`); args.push(f[key]); }
  }
  if (f.from) { where.push("date >= ?"); args.push(f.from); }
  if (f.to) { where.push("date <= ?"); args.push(f.to); }
  for (const word of (f.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push("description LIKE ? ESCAPE '\\'");
    args.push(`%${word.replace(/[\\%_]/g, "\\$&")}%`);
  }
  return db
    .prepare(`SELECT * FROM reports WHERE ${where.join(" AND ")} ORDER BY date DESC, created_at DESC LIMIT ?`)
    .all(...args, limit) as Report[];
}

export function myReports(db: Db, actor: Actor): Report[] {
  return db
    .prepare("SELECT * FROM reports WHERE owner_id = ? ORDER BY created_at DESC")
    .all(actor.id) as Report[];
}

/** דיווח שבוטל או הוחזר גלוי רק לבעליו ולצדדים בתביעה עליו. */
export function viewReport(db: Db, actor: Actor, id: string): Report {
  const report = findReport(db, id);
  if (report.status !== "cancelled" && report.status !== "returned") return report;
  if (report.owner_id === actor.id) return report;
  const party = db
    .prepare(
      `SELECT 1 FROM claims c JOIN reports f ON f.id = c.found_id
       WHERE (c.lost_id = ? OR c.found_id = ?) AND (c.claimant_id = ? OR f.owner_id = ?)`,
    )
    .get(id, id, actor.id, actor.id);
  if (!party) throw new NotFound();
  return report;
}

export type MatchView = Match & { other: Report };

/** התאמות פעילות לדיווח של המשתמש. */
export function matchesFor(db: Db, actor: Actor, reportId: string): MatchView[] {
  const report = findReport(db, reportId);
  if (report.owner_id !== actor.id) throw new NotFound();
  const [mine, theirs] = report.type === "lost" ? ["lost_id", "found_id"] : ["found_id", "lost_id"];
  const rows = db
    .prepare(`SELECT * FROM matches WHERE ${mine} = ? AND active = 1 ORDER BY score DESC`)
    .all(reportId) as (Match & Record<string, string>)[];
  return rows
    .map((m) => ({ ...m, other: findReport(db, m[theirs]) }))
    .filter((m) => m.other.status === "open" || m.other.status === "verifying");
}

export function rateMatch(db: Db, actor: Actor, matchId: string, relevant: boolean) {
  const result = db
    .prepare(
      `UPDATE matches SET relevant = ? WHERE id = ?
       AND lost_id IN (SELECT id FROM reports WHERE owner_id = ?)`,
    )
    .run(relevant ? 1 : 0, matchId, actor.id);
  if (!result.changes) throw new NotFound();
}
