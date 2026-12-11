import type { Actor } from "@/lib/auth";
import type { Db } from "@/lib/db";
import { NotFound } from "@/lib/errors";
import type { Report } from "./reports";

function requireAdmin(actor: Actor) {
  if (actor.role !== "admin") throw new NotFound();
}

export function suspendedReports(db: Db, actor: Actor) {
  requireAdmin(actor);
  return db.prepare("SELECT * FROM reports WHERE type='found' AND status='suspended' ORDER BY updated_at").all() as Report[];
}

const percent = (part: number, whole: number) => (whole ? Math.round((100 * part) / whole) : null);

export function metrics(db: Db, actor: Actor) {
  requireAdmin(actor);
  const one = <T>(sql: string) => db.prepare(sql).get() as T;

  const lost = one<{ total: number; returned: number }>(
    "SELECT count(*) total, coalesce(sum(status='returned'),0) returned FROM reports WHERE type='lost' AND status<>'cancelled'",
  );
  // שעות עד ההתאמה הראשונה: מפרסום דיווח האובדן, ומהרגע ששני הדיווחים קיימים.
  const timing = one<{ matched: number; fast: number; fastBoth: number }>(`
    SELECT count(*) matched,
      coalesce(sum((julianday(first_match) - julianday(lost_at)) * 24 <= 24), 0) fast,
      coalesce(sum((julianday(first_match) - julianday(max(lost_at, found_at))) * 24 <= 24), 0) fastBoth
    FROM (SELECT min(m.created_at) first_match, l.created_at lost_at, f.created_at found_at
          FROM matches m JOIN reports l ON l.id=m.lost_id JOIN reports f ON f.id=m.found_id
          WHERE l.status<>'cancelled' GROUP BY m.lost_id)`);
  const relevance = one<{ rated: number; relevant: number }>(
    "SELECT count(relevant) rated, coalesce(sum(relevant),0) relevant FROM matches",
  );
  const rating = one<{ avg: number | null; n: number }>("SELECT avg(score) avg, count(*) n FROM ratings");
  const back = one<{ approved: number; fast: number }>(`
    SELECT count(*) approved,
      coalesce(sum(received_at IS NOT NULL AND (julianday(received_at) - julianday(approved_at)) * 24 <= 72), 0) fast
    FROM claims WHERE status IN ('approved','completed')`);

  return {
    lostTotal: lost.total,
    returnRate: percent(lost.returned, lost.total),
    matchWithin24h: percent(timing.fast, timing.matched),
    matchWithin24hBoth: percent(timing.fastBoth, timing.matched),
    unmatchedRate: percent(lost.total - timing.matched, lost.total),
    relevance: percent(relevance.relevant, relevance.rated),
    ratedMatches: relevance.rated,
    satisfaction: rating.avg === null ? null : Math.round(rating.avg * 10) / 10,
    ratings: rating.n,
    returnedWithin72h: percent(back.fast, back.approved),
  };
}
