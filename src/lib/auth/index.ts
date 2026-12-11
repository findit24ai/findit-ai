import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { z } from "zod";
import { newId, now, type Db } from "@/lib/db";
import { AppError } from "@/lib/errors";

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const SESSION_DAYS = 14;

export type Actor = { id: string; role: "student" | "admin"; display_name: string };

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `${salt.toString("hex")}:${key.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string) {
  const [salt, key] = stored.split(":").map((s) => Buffer.from(s, "hex"));
  return timingSafeEqual(await scryptAsync(password, salt, 64), key);
}

const registration = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("כתובת דוא״ל לא תקינה")),
  password: z.string().min(8, "הסיסמה חייבת לכלול לפחות 8 תווים").max(200),
  display_name: z.string().trim().min(2, "יש להזין שם תצוגה").max(40),
});

export async function register(
  db: Db,
  input: unknown,
  role: Actor["role"] = "student",
): Promise<Actor> {
  const parsed = registration.safeParse(input);
  if (!parsed.success) throw new AppError(parsed.error.issues[0].message);
  const { email, password, display_name } = parsed.data;
  const hash = await hashPassword(password);
  const id = newId();
  const result = db
    .prepare(
      `INSERT INTO users (id,email,password_hash,display_name,role,created_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT(email) DO NOTHING`,
    )
    .run(id, email, hash, display_name, role, now());
  if (!result.changes) throw new AppError("כבר קיים חשבון עם כתובת הדוא״ל הזו");
  return { id, role, display_name };
}

const DUMMY_HASH = `${"00".repeat(16)}:${"00".repeat(64)}`;

export async function login(db: Db, email: string, password: string): Promise<Actor> {
  const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email.trim()) as
    | (Actor & { password_hash: string })
    | undefined;
  const ok = await verifyPassword(password.slice(0, 200), user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) throw new AppError("דוא״ל או סיסמה שגויים");
  return { id: user.id, role: user.role, display_name: user.display_name };
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export function createSession(db: Db, userId: string) {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000);
  db.prepare("INSERT INTO sessions VALUES (?,?,?)").run(hashToken(token), userId, expires.toISOString());
  return { token, expires };
}

export function userForToken(db: Db, token: string | undefined): Actor | null {
  if (!token) return null;
  return (
    (db
      .prepare(
        `SELECT u.id, u.role, u.display_name FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hashToken(token), now()) as Actor | undefined) ?? null
  );
}

export function deleteSession(db: Db, token: string) {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashToken(token));
}
