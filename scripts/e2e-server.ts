// שרת לבדיקות E2E: מסד e2e נקי, עם משתמש אחראי אחד.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { register } from "@/lib/auth";
import { dataPaths, openDb } from "@/lib/db";

async function main() {
  const paths = dataPaths("e2e");
  for (const f of [paths.db, `${paths.db}-wal`, `${paths.db}-shm`]) fs.rmSync(f, { force: true });
  fs.rmSync(paths.photos, { recursive: true, force: true });
  const db = openDb(paths.db);
  await register(db, { email: "admin@e2e.example", password: "admin1234", display_name: "אחראי" }, "admin");
  db.close();
  spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3100"], {
    stdio: "inherit",
    env: { ...process.env, FINDIT_PROFILE: "e2e" },
  });
}

main();
