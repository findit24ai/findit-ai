import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { getDb } from "@/lib/db";
import { createSession, deleteSession, userForToken, type Actor } from "./index";

const COOKIE = "findit_session";

export const currentUser = cache(async (): Promise<Actor | null> => {
  const jar = await cookies();
  return userForToken(getDb(), jar.get(COOKIE)?.value);
});

export async function requireUser(): Promise<Actor> {
  return (await currentUser()) ?? redirect("/login");
}

export async function startSession(userId: string) {
  const { token, expires } = createSession(getDb(), userId);
  // ללא secure: ההדגמה רצה ב-http על localhost.
  (await cookies()).set(COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", expires });
}

export async function endSession() {
  const jar = await cookies();
  const token = jar.get(COOKIE)?.value;
  if (token) deleteSession(getDb(), token);
  jar.delete(COOKIE);
}
