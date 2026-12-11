import { notFound } from "next/navigation";
import { NotFound } from "./errors";

export function orNotFound<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof NotFound) notFound();
    throw e;
  }
}
