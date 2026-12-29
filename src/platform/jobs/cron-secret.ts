import { sameSecret } from "@/shared/same-secret";

/**
 * Whether a request carries `Authorization: Bearer $CRON_SECRET`. Without the variable no request does. It is read here and
 * not through `env()`, so an unset one refuses the request instead of depending on the rest of the environment.
 */
export function hasCronSecret(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  return !!secret && sameSecret(request.headers.get("authorization") ?? "", `Bearer ${secret}`);
}
