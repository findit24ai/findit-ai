import type { Actor } from "@/lib/auth";
import { newId, now, type Db } from "@/lib/db";
import { NotFound } from "@/lib/errors";

export type Notification = {
  id: string; text: string; href: string; read: number; created_at: string;
};

export function notify(db: Db, userId: string, text: string, href: string) {
  db.prepare("INSERT INTO notifications (id,user_id,text,href,created_at) VALUES (?,?,?,?,?)")
    .run(newId(), userId, text, href, now());
}

export function listNotifications(db: Db, actor: Actor) {
  return db
    .prepare("SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100")
    .all(actor.id) as Notification[];
}

export function unreadCount(db: Db, actor: Actor) {
  return (db.prepare("SELECT count(*) n FROM notifications WHERE user_id=? AND read=0").get(actor.id) as { n: number }).n;
}

/** מסמן כנקרא ומחזיר את היעד. */
export function openNotification(db: Db, actor: Actor, id: string): string {
  const row = db
    .prepare("UPDATE notifications SET read=1 WHERE id=? AND user_id=? RETURNING href")
    .get(id, actor.id) as { href: string } | undefined;
  if (!row) throw new NotFound();
  return row.href;
}

export function markAllRead(db: Db, actor: Actor) {
  db.prepare("UPDATE notifications SET read=1 WHERE user_id=?").run(actor.id);
}
