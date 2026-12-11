import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Actor } from "@/lib/auth";
import { newId, write, type Db } from "@/lib/db";
import { AppError, NotFound } from "@/lib/errors";
import { findReport, ownOpenReport } from "./reports";

export const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
type Photo = { id: string; report_id: string; filename: string; mime: string };

/** בודק את תוכן הקובץ ומקודד מחדש; כך נמחקים גם נתוני מיקום (EXIF). */
export async function preparePhoto(data: Buffer): Promise<Buffer> {
  if (data.length > MAX_PHOTO_BYTES) throw new AppError("התמונה גדולה מ-5MB");
  try {
    const image = sharp(data, { limitInputPixels: 50_000_000 });
    const { format } = await image.metadata();
    if (!["jpeg", "png", "webp"].includes(format ?? "")) throw new Error("format");
    return await image.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true }).webp().toBuffer();
  } catch {
    throw new AppError("יש להעלות תמונה תקינה מסוג JPEG,‏ PNG או WebP");
  }
}

/** data חייב להגיע מ-preparePhoto. */
export function attachPhoto(db: Db, dir: string, actor: Actor, reportId: string, data: Buffer) {
  ownOpenReport(db, actor, reportId);
  fs.mkdirSync(dir, { recursive: true });
  const id = newId();
  const filename = `${id}.webp`;
  fs.writeFileSync(path.join(dir, filename), data);
  const old = write(db, () => {
    ownOpenReport(db, actor, reportId);
    const previous = db.prepare("DELETE FROM report_photos WHERE report_id=? RETURNING *").get(reportId) as Photo | undefined;
    db.prepare("INSERT INTO report_photos VALUES (?,?,?,?)").run(id, reportId, filename, "image/webp");
    return previous;
  });
  if (old) fs.rmSync(path.join(dir, old.filename), { force: true });
}

function mayView(db: Db, actor: Actor, reportId: string) {
  const report = findReport(db, reportId);
  if (report.owner_id === actor.id) return true;
  if (report.type === "found") {
    if (actor.role === "admin" && report.status === "suspended") return true;
    return !!db
      .prepare("SELECT 1 FROM claims WHERE found_id=? AND claimant_id=? AND status IN ('approved','completed')")
      .get(reportId, actor.id);
  }
  return !!db
    .prepare(
      `SELECT 1 FROM claims c JOIN reports f ON f.id = c.found_id
       WHERE c.lost_id = ? AND c.status NOT IN ('rejected','withdrawn')
       AND (f.owner_id = ? OR (? = 'admin' AND f.status = 'suspended'))`,
    )
    .get(reportId, actor.id, actor.role);
}

/** מזהה התמונה של הדיווח, רק אם המשתמש רשאי לראותה. */
export function visiblePhotoId(db: Db, actor: Actor, reportId: string): string | null {
  if (!mayView(db, actor, reportId)) return null;
  const row = db.prepare("SELECT id FROM report_photos WHERE report_id=?").get(reportId) as { id: string } | undefined;
  return row?.id ?? null;
}

export function readPhoto(db: Db, dir: string, actor: Actor, photoId: string) {
  const photo = db.prepare("SELECT * FROM report_photos WHERE id=?").get(photoId) as Photo | undefined;
  if (!photo || !mayView(db, actor, photo.report_id)) throw new NotFound();
  return { data: fs.readFileSync(path.join(dir, photo.filename)), mime: photo.mime };
}
