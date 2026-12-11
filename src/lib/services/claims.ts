import { z } from "zod";
import type { Actor } from "@/lib/auth";
import type { ClaimStatus } from "@/lib/constants";
import { newId, now, write, type Db } from "@/lib/db";
import { AppError, NotFound } from "@/lib/errors";
import { notify } from "./notifications";
import { findReport, ownOpenReport, setStatus, type Report } from "./reports";

export type Claim = {
  id: string;
  lost_id: string;
  found_id: string;
  claimant_id: string;
  details: string;
  extra_details: string | null;
  status: ClaimStatus;
  created_at: string;
  approved_at: string | null;
  handed_at: string | null;
  received_at: string | null;
};
export type ClaimRole = "claimant" | "finder" | "admin";
export type Message = { id: string; sender_id: string; body: string; created_at: string };

const text = (min: number, max: number, message: string) => z.string().trim().min(min, message).max(max, "הטקסט ארוך מדי");
const detailsInput = text(5, 1000, "יש לפרט סימנים מזהים (לפחות 5 תווים)");
const messageInput = text(1, 1000, "אי אפשר לשלוח הודעה ריקה");

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new AppError(r.error.issues[0].message);
  return r.data;
}

function load(db: Db, actor: Actor, id: string): { claim: Claim; found: Report; role: ClaimRole } {
  const claim = db.prepare("SELECT * FROM claims WHERE id=?").get(id) as Claim | undefined;
  if (!claim) throw new NotFound();
  const found = findReport(db, claim.found_id);
  if (claim.claimant_id === actor.id) return { claim, found, role: "claimant" };
  if (found.owner_id === actor.id) return { claim, found, role: "finder" };
  if (actor.role === "admin" && found.status === "suspended") return { claim, found, role: "admin" };
  throw new NotFound();
}

function need(ok: boolean, message = "אין הרשאה לפעולה הזו") {
  if (!ok) throw new AppError(message);
}

const setClaim = (db: Db, id: string, status: ClaimStatus) =>
  db.prepare("UPDATE claims SET status=? WHERE id=?").run(status, id);

function activeClaims(db: Db, foundId: string) {
  return db
    .prepare("SELECT * FROM claims WHERE found_id=? AND status IN ('pending','disputed') ORDER BY created_at")
    .all(foundId) as Claim[];
}

const href = (id: string) => `/claims/${id}`;

export function createClaim(db: Db, actor: Actor, foundId: string, lostId: string, rawDetails: unknown): Claim {
  const details = parse(detailsInput, rawDetails);
  return write(db, () => {
    const found = findReport(db, foundId);
    need(found.type === "found" && found.owner_id !== actor.id, "אי אפשר לתבוע את הדיווח הזה");
    need(found.status === "open" || found.status === "verifying", "החפץ כבר אינו פתוח לתביעות");
    const lost = ownOpenReport(db, actor, lostId);
    need(lost.type === "lost", "יש לבחור דיווח על חפץ שאבד");
    const earlier = db.prepare("SELECT 1 FROM claims WHERE found_id=? AND claimant_id=?").get(foundId, actor.id);
    need(!earlier, "כבר הגשת תביעה על החפץ הזה");

    const rivals = activeClaims(db, foundId);
    const id = newId();
    db.prepare(
      "INSERT INTO claims (id,lost_id,found_id,claimant_id,details,status,created_at) VALUES (?,?,?,?,?,?,?)",
    ).run(id, lostId, foundId, actor.id, details, rivals.length ? "disputed" : "pending", now());
    setStatus(db, lostId, "verifying");
    setStatus(db, foundId, "verifying");

    for (const rival of rivals.filter((r) => r.status === "pending")) {
      setClaim(db, rival.id, "disputed");
      notify(db, rival.claimant_id, "הוגשה תביעה נוספת על אותו חפץ. נדרשים פרטים מזהים נוספים.", href(rival.id));
    }
    notify(
      db, found.owner_id,
      rivals.length ? "יש כמה טוענים לבעלות על החפץ שמצאת." : "הוגשה תביעת בעלות על החפץ שמצאת.",
      href(id),
    );
    return load(db, actor, id).claim;
  });
}

export function addExtraDetails(db: Db, actor: Actor, id: string, raw: unknown) {
  const extra = parse(detailsInput, raw);
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(role === "claimant" && claim.status === "disputed" && !claim.extra_details, "לא ניתן להוסיף פרטים כעת");
    db.prepare("UPDATE claims SET extra_details=? WHERE id=?").run(extra, id);
    notify(db, found.owner_id, "התקבלו פרטים נוספים בתביעה שבמחלוקת.", href(id));
  });
}

export function approveClaim(db: Db, actor: Actor, id: string) {
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(role === "admin" || (role === "finder" && found.status === "verifying"));
    const all = activeClaims(db, claim.found_id);
    need(all.some((c) => c.id === id), "התביעה כבר טופלה");
    if (role === "finder") {
      need(
        claim.status === "pending" || all.every((c) => c.extra_details),
        "יש להמתין לפרטים הנוספים מכל הטוענים לבעלות",
      );
    }
    db.prepare("UPDATE claims SET status='approved', approved_at=? WHERE id=?").run(now(), id);
    setStatus(db, claim.found_id, "coordinating");
    setStatus(db, claim.lost_id, "coordinating");
    notify(db, claim.claimant_id, "התביעה שלך אושרה. אפשר לתאם את החזרת החפץ.", href(id));
    if (role === "admin") notify(db, found.owner_id, "האחראי הכריע במחלוקת. אפשר לתאם את ההחזרה.", href(id));
    for (const other of all) if (other.id !== id) close(db, other, "rejected");
  });
}

function close(db: Db, claim: Claim, status: "rejected" | "withdrawn") {
  setClaim(db, claim.id, status);
  setStatus(db, claim.lost_id, "open");
  if (status === "rejected") {
    notify(db, claim.claimant_id, "התביעה שלך לא אושרה. הדיווח שלך נשאר פתוח.", href(claim.id));
  }
}

/** דחייה על ידי המוצא/האחראי, או ביטול על ידי התובע. אפשרי עד המסירה. */
export function closeClaim(db: Db, actor: Actor, id: string) {
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(["pending", "disputed", "approved"].includes(claim.status) && !claim.handed_at, "התביעה כבר טופלה");
    need(role !== "finder" || found.status !== "suspended", "המחלוקת הועברה לטיפול האחראי");
    close(db, claim, role === "claimant" ? "withdrawn" : "rejected");
    if (role === "claimant") notify(db, found.owner_id, "התובע ביטל את תביעת הבעלות.", href(id));
    if (!activeClaims(db, claim.found_id).length) setStatus(db, claim.found_id, "open");
  });
}

export function escalate(db: Db, actor: Actor, id: string) {
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(role === "finder" && found.status === "verifying" && claim.status === "disputed", "אין מחלוקת להעברה");
    setStatus(db, claim.found_id, "suspended");
    for (const c of activeClaims(db, claim.found_id)) {
      notify(db, c.claimant_id, "ההחזרה הושהתה והועברה לטיפול האחראי בקמפוס.", href(c.id));
    }
    const admins = db.prepare("SELECT id FROM users WHERE role='admin'").all() as { id: string }[];
    for (const a of admins) notify(db, a.id, "מחלוקת חדשה ממתינה לטיפול.", "/admin");
  });
}

export function markHanded(db: Db, actor: Actor, id: string) {
  write(db, () => {
    const { claim, role } = load(db, actor, id);
    need(role === "finder" && claim.status === "approved" && !claim.handed_at);
    db.prepare("UPDATE claims SET handed_at=? WHERE id=?").run(now(), id);
    notify(db, claim.claimant_id, "המוצא סימן שהחפץ נמסר. יש לאשר את הקבלה.", href(id));
  });
}

export function confirmReceived(db: Db, actor: Actor, id: string) {
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(role === "claimant" && claim.status === "approved" && !!claim.handed_at, "יש להמתין שהמוצא יסמן מסירה");
    db.prepare("UPDATE claims SET status='completed', received_at=? WHERE id=?").run(now(), id);
    setStatus(db, claim.found_id, "returned");
    setStatus(db, claim.lost_id, "returned");
    notify(db, found.owner_id, "החפץ הוחזר לבעליו. תודה על העזרה!", href(id));
  });
}

export function sendMessage(db: Db, actor: Actor, id: string, raw: unknown) {
  const body = parse(messageInput, raw);
  write(db, () => {
    const { claim, found, role } = load(db, actor, id);
    need(role !== "admin" && claim.status === "approved", "ההודעות נפתחות רק אחרי אישור התביעה");
    db.prepare("INSERT INTO messages VALUES (?,?,?,?,?)").run(newId(), id, actor.id, body, now());
    notify(db, role === "finder" ? claim.claimant_id : found.owner_id, "התקבלה הודעה חדשה בתיאום ההחזרה.", href(id));
  });
}

export function rateClaim(db: Db, actor: Actor, id: string, score: number) {
  const { claim, role } = load(db, actor, id);
  need(role !== "admin" && claim.status === "completed");
  need(Number.isInteger(score) && score >= 1 && score <= 5, "יש לבחור דירוג מ-1 עד 5");
  db.prepare("INSERT OR IGNORE INTO ratings VALUES (?,?,?,?)").run(id, actor.id, score, now());
}

export function viewClaim(db: Db, actor: Actor, id: string) {
  const { claim, found, role } = load(db, actor, id);
  const open = ["approved", "completed"].includes(claim.status);
  const messages = open && role !== "admin"
    ? (db.prepare("SELECT * FROM messages WHERE claim_id=? ORDER BY created_at").all(id) as Message[])
    : [];
  const rating = db.prepare("SELECT score FROM ratings WHERE claim_id=? AND user_id=?").get(id, actor.id) as
    | { score: number } | undefined;
  return { claim, found, lost: findReport(db, claim.lost_id), role, messages, rating: rating?.score ?? null };
}

/** תביעות על דיווח "נמצא": למוצא, ולאחראי רק כשהדיווח מושהה. */
export function claimsOnFound(db: Db, actor: Actor, foundId: string): Claim[] {
  const found = findReport(db, foundId);
  const allowed = found.owner_id === actor.id || (actor.role === "admin" && found.status === "suspended");
  if (!allowed) return [];
  return db.prepare("SELECT * FROM claims WHERE found_id=? ORDER BY created_at").all(foundId) as Claim[];
}

export function myClaims(db: Db, actor: Actor): Claim[] {
  return db.prepare("SELECT * FROM claims WHERE claimant_id=? ORDER BY created_at DESC").all(actor.id) as Claim[];
}

export function myClaimOn(db: Db, actor: Actor, foundId: string): Claim | null {
  return (db.prepare("SELECT * FROM claims WHERE found_id=? AND claimant_id=?").get(foundId, actor.id) as Claim) ?? null;
}
