import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { createSession, deleteSession, login, register, userForToken } from "@/lib/auth";
import { openDb } from "@/lib/db";
import { NotFound } from "@/lib/errors";
import * as admin from "@/lib/services/admin";
import * as claims from "@/lib/services/claims";
import { listNotifications, openNotification } from "@/lib/services/notifications";
import { attachPhoto, preparePhoto, readPhoto, visiblePhotoId } from "@/lib/services/photos";
import * as reports from "@/lib/services/reports";
import { report, setup } from "./helpers";

describe("חשבונות", () => {
  it("הרשמה, התחברות ו-session", async () => {
    const db = openDb(":memory:");
    const user = await register(db, { email: "X@example.test", password: "password1", display_name: "נועם", role: "admin" });
    expect(user.role).toBe("student");
    await expect(register(db, { email: "x@example.test", password: "password1", display_name: "נועם" })).rejects.toThrow("כבר קיים");
    await expect(login(db, "x@example.test", "wrong")).rejects.toThrow("שגויים");
    await expect(login(db, "none@example.test", "password1")).rejects.toThrow("שגויים");
    const { token } = createSession(db, (await login(db, "x@example.test", "password1")).id);
    expect(userForToken(db, token)?.id).toBe(user.id);
    expect(userForToken(db, "bad")).toBeNull();
    db.prepare("UPDATE sessions SET expires_at='2000-01-01'").run();
    expect(userForToken(db, token)).toBeNull();
    deleteSession(db, token);
  });
});

describe("דיווחים והתאמות", () => {
  it.each([["lost", "found"], ["found", "lost"]] as const)("התראה אחת למאבד: %s ואז %s", (first, second) => {
    const { db, finder, a } = setup();
    const owner = { lost: a, found: finder };
    report(db, owner[first], first);
    const r = report(db, owner[second], second);
    expect(listNotifications(db, a)).toHaveLength(1);
    expect(listNotifications(db, finder)).toHaveLength(0);
    reports.updateReport(db, owner[second], r.id, { ...r, description: "אוזניות שחורות גדולות" });
    expect(listNotifications(db, a)).toHaveLength(1);
  });

  it("קטגוריה שונה אינה מתאימה; עריכה יוצרת התאמה", () => {
    const { db, finder, a } = setup();
    report(db, a, "lost");
    const f = report(db, finder, "found", { category: "keys" });
    expect(listNotifications(db, a)).toHaveLength(0);
    reports.updateReport(db, finder, f.id, { ...f, category: "headphones" });
    expect(listNotifications(db, a)).toHaveLength(1);
  });

  it("רק הבעלים עורך, מבטל או רואה התאמות", () => {
    const { db, a, stranger } = setup();
    const r = report(db, a, "lost");
    expect(() => reports.updateReport(db, stranger, r.id, r)).toThrow(NotFound);
    expect(() => reports.cancelReport(db, stranger, r.id)).toThrow(NotFound);
    expect(() => reports.matchesFor(db, stranger, r.id)).toThrow(NotFound);
    reports.cancelReport(db, a, r.id);
    expect(() => reports.viewReport(db, stranger, r.id)).toThrow(NotFound);
    expect(reports.searchReports(db, stranger, {})).toHaveLength(0);
    expect(() => reports.updateReport(db, a, r.id, r)).toThrow();
  });

  it("קלט לא תקין נדחה", () => {
    const { db, a } = setup();
    expect(() => report(db, a, "lost", { date: "2999-01-01" })).toThrow("בעתיד");
    expect(() => report(db, a, "lost", { category: "spaceship" })).toThrow();
    expect(() => report(db, a, "lost", { description: "" })).toThrow();
  });

  it("חיפוש לפי מאפיינים, והתו % אינו תו כללי", () => {
    const { db, a, finder } = setup();
    report(db, finder, "found", { description: "אוזניות שחורות Sony" });
    expect(reports.searchReports(db, a, { color: "black", q: "Sony" })).toHaveLength(1);
    expect(reports.searchReports(db, a, { color: "red" })).toHaveLength(0);
    expect(reports.searchReports(db, a, { q: "%" })).toHaveLength(0);
  });

  it("משוב רלוונטיות והתראה – רק לבעלים", () => {
    const { db, a, finder, stranger } = setup();
    const lost = report(db, a, "lost");
    report(db, finder, "found");
    const [m] = reports.matchesFor(db, a, lost.id);
    expect(() => reports.rateMatch(db, stranger, m.id, true)).toThrow(NotFound);
    reports.rateMatch(db, a, m.id, true);
    expect(() => openNotification(db, stranger, listNotifications(db, a)[0].id)).toThrow(NotFound);
  });
});

function claimed() {
  const s = setup();
  const lost = report(s.db, s.a, "lost");
  const found = report(s.db, s.finder, "found");
  const claim = claims.createClaim(s.db, s.a, found.id, lost.id, "מדבקה של ירח בפנים");
  return { ...s, lost, found, claim, status: (id: string) => reports.findReport(s.db, id).status };
}

describe("תביעות והחזרה", () => {
  it("תהליך מלא", () => {
    const { db, a, finder, stranger, lost, found, claim, status } = claimed();
    expect(status(found.id)).toBe("verifying");
    expect(() => claims.sendMessage(db, a, claim.id, "היי")).toThrow("אחרי אישור");
    expect(() => claims.approveClaim(db, a, claim.id)).toThrow();
    claims.approveClaim(db, finder, claim.id);
    expect(() => claims.approveClaim(db, finder, claim.id)).toThrow();
    claims.sendMessage(db, a, claim.id, "ניפגש בכניסה לספרייה?");
    expect(claims.viewClaim(db, finder, claim.id).messages).toHaveLength(1);
    expect(() => claims.sendMessage(db, stranger, claim.id, "x")).toThrow(NotFound);
    expect(() => claims.confirmReceived(db, a, claim.id)).toThrow("להמתין");
    claims.markHanded(db, finder, claim.id);
    expect(() => claims.closeClaim(db, finder, claim.id)).toThrow();
    claims.confirmReceived(db, a, claim.id);
    expect([status(lost.id), status(found.id)]).toEqual(["returned", "returned"]);
    claims.rateClaim(db, a, claim.id, 5);
    expect(() => claims.rateClaim(db, a, claim.id, 9)).toThrow();
    const lost2 = report(db, stranger, "lost");
    expect(() => claims.createClaim(db, stranger, found.id, lost2.id, "סימן כלשהו")).toThrow("אינו פתוח");
    expect(reports.searchReports(db, stranger, { type: "found" })).toHaveLength(0);
  });

  it("זר ומנהל אינם רואים תביעה רגילה", () => {
    const { db, stranger, admin: adm, claim, found } = claimed();
    for (const who of [stranger, adm]) {
      expect(() => claims.viewClaim(db, who, claim.id)).toThrow(NotFound);
      expect(claims.claimsOnFound(db, who, found.id)).toHaveLength(0);
    }
  });

  it("דחייה וביטול מחזירים לסטטוס פתוח", () => {
    const x = claimed();
    claims.closeClaim(x.db, x.finder, x.claim.id);
    expect([x.status(x.lost.id), x.status(x.found.id)]).toEqual(["open", "open"]);
    expect(() => claims.createClaim(x.db, x.a, x.found.id, x.lost.id, "ניסיון נוסף")).toThrow("כבר הגשת");
    const y = claimed();
    claims.approveClaim(y.db, y.finder, y.claim.id);
    claims.closeClaim(y.db, y.a, y.claim.id);
    expect([y.status(y.lost.id), y.status(y.found.id)]).toEqual(["open", "open"]);
  });

  it("אי אפשר לתבוע חפץ שלך, או עם דיווח של אחר", () => {
    const { db, a, b, finder } = setup();
    const lost = report(db, a, "lost");
    const found = report(db, finder, "found");
    const own = report(db, finder, "lost");
    expect(() => claims.createClaim(db, finder, found.id, own.id, "סימן כלשהו")).toThrow();
    expect(() => claims.createClaim(db, b, found.id, lost.id, "סימן כלשהו")).toThrow(NotFound);
  });

  function dispute() {
    const x = claimed();
    const lostB = report(x.db, x.b, "lost");
    const second = claims.createClaim(x.db, x.b, x.found.id, lostB.id, "שריטה בצד ימין");
    return { ...x, lostB, second };
  }

  it("שני תובעים: אין אישור לפני פרטים מכולם, והשני נדחה", () => {
    const { db, a, b, finder, claim, second, lostB, status } = dispute();
    expect(claims.viewClaim(db, a, claim.id).claim.status).toBe("disputed");
    expect(() => claims.viewClaim(db, a, second.id)).toThrow(NotFound);
    expect(() => claims.approveClaim(db, finder, claim.id)).toThrow("להמתין");
    claims.addExtraDetails(db, a, claim.id, "מספר סידורי מסתיים ב-42");
    expect(() => claims.approveClaim(db, finder, claim.id)).toThrow("להמתין");
    claims.addExtraDetails(db, b, second.id, "לא זוכרת עוד פרטים");
    claims.approveClaim(db, finder, claim.id);
    expect(claims.viewClaim(db, b, second.id).claim.status).toBe("rejected");
    expect(status(lostB.id)).toBe("open");
  });

  it("העברה לאחראי: השהיה, והכרעה שלו בלבד", () => {
    const { db, a, finder, admin: adm, stranger, claim, found, status } = dispute();
    claims.escalate(db, finder, claim.id);
    expect(status(found.id)).toBe("suspended");
    expect(() => claims.approveClaim(db, finder, claim.id)).toThrow();
    expect(() => admin.suspendedReports(db, stranger)).toThrow(NotFound);
    expect(admin.suspendedReports(db, adm)).toHaveLength(1);
    claims.approveClaim(db, adm, claim.id);
    expect(() => claims.viewClaim(db, adm, claim.id)).toThrow(NotFound);
    claims.sendMessage(db, a, claim.id, "תודה");
  });

  it("האחראי דוחה את כולן והדיווח נפתח מחדש", () => {
    const { db, finder, admin: adm, claim, second, found, status } = dispute();
    claims.escalate(db, finder, claim.id);
    claims.closeClaim(db, adm, claim.id);
    claims.closeClaim(db, adm, second.id);
    expect(status(found.id)).toBe("open");
  });

  it("המסד עצמו חוסם שני אישורים ומעבר סטטוס לא חוקי נדחה", () => {
    const { db, claim, second, found } = dispute();
    db.prepare("UPDATE claims SET status='approved' WHERE id=?").run(claim.id);
    expect(() => db.prepare("UPDATE claims SET status='approved' WHERE id=?").run(second.id)).toThrow(/UNIQUE/);
    expect(() => reports.setStatus(db, found.id, "returned")).toThrow("אינה אפשרית");
  });

  it("כישלון באמצע פעולה אינו משאיר שינוי חלקי", () => {
    const { db, b, finder, stranger } = setup();
    const found = report(db, finder, "found");
    const lost = report(db, b, "lost");
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT,'boom'); END");
    expect(() => claims.createClaim(db, b, found.id, lost.id, "סימן כלשהו")).toThrow("boom");
    expect(reports.findReport(db, found.id).status).toBe("open");
    expect(claims.myClaims(db, b)).toHaveLength(0);
    expect(stranger).toBeTruthy();
  });

  it("מדדים", () => {
    const { db, a, finder, admin: adm, claim } = claimed();
    claims.approveClaim(db, finder, claim.id);
    claims.markHanded(db, finder, claim.id);
    claims.confirmReceived(db, a, claim.id);
    claims.rateClaim(db, a, claim.id, 4);
    expect(admin.metrics(db, adm)).toMatchObject({
      returnRate: 100, matchWithin24h: 100, matchWithin24hBoth: 100, unmatchedRate: 0,
      satisfaction: 4, returnedWithin72h: 100, relevance: null,
    });
    expect(() => admin.metrics(db, a)).toThrow(NotFound);
  });
});

describe("תמונות", () => {
  const image = () => sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } }).jpeg();

  it("הרשאות צפייה לאורך התהליך", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "findit-"));
    const { db, a, b, finder, stranger, admin: adm } = setup();
    const found = report(db, finder, "found");
    const lost = report(db, a, "lost");
    const data = await preparePhoto(await image().toBuffer());
    attachPhoto(db, dir, finder, found.id, data);
    attachPhoto(db, dir, a, lost.id, data);
    expect(() => attachPhoto(db, dir, stranger, found.id, data)).toThrow(NotFound);
    const fp = visiblePhotoId(db, finder, found.id)!;
    const lp = visiblePhotoId(db, a, lost.id)!;
    const sees = (who: typeof a, id: string) => {
      try { return readPhoto(db, dir, who, id).data.length > 0; } catch (e) { expect(e).toBeInstanceOf(NotFound); return false; }
    };
    expect([a, b, stranger, adm].map((u) => sees(u, fp))).toEqual([false, false, false, false]);
    expect([finder, stranger, adm].map((u) => sees(u, lp))).toEqual([false, false, false]);

    const c = claims.createClaim(db, a, found.id, lost.id, "סימן מזהה");
    expect(sees(a, fp)).toBe(false);
    expect(sees(finder, lp)).toBe(true);
    const lostB = report(db, b, "lost");
    claims.createClaim(db, b, found.id, lostB.id, "סימן אחר");
    claims.escalate(db, finder, c.id);
    expect([sees(adm, fp), sees(a, fp)]).toEqual([true, false]);
    claims.approveClaim(db, adm, c.id);
    expect([a, b, adm, stranger].map((u) => sees(u, fp))).toEqual([true, false, false, false]);
    claims.closeClaim(db, finder, c.id);
    expect([sees(a, fp), sees(finder, lp)]).toEqual([false, false]);
    fs.rmSync(dir, { recursive: true });
  });

  it("קובץ מזויף נדחה ו-EXIF נמחק", async () => {
    await expect(preparePhoto(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg' width='1' height='1'/>"))).rejects.toThrow("תקינה");
    await expect(preparePhoto(Buffer.alloc(6 * 1024 * 1024))).rejects.toThrow("5MB");
    const tagged = await image().withExif({ IFD0: { Copyright: "secret" } }).toBuffer();
    expect((await sharp(tagged).metadata()).exif).toBeTruthy();
    expect((await sharp(await preparePhoto(tagged)).metadata()).exif).toBeUndefined();
  });
});
