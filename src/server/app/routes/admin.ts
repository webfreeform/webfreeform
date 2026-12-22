import { Hono } from "hono";
import { adminUsers } from "../../formSites";
import { AppError } from "../errors";
import { self, type AppEnv } from "../http";

/**
 * Site admin routes: only the person who runs this instance (users.role = 'admin', set by hand in D1). Everyone else
 * gets the same 404 as a route that doesn't exist. This is not the workspace "admin" role of a team.
 */
export const adminRoutes = new Hono<AppEnv>().get("/api/app/admin/users", async (c) => {
  if (self(c).role !== "admin") throw new AppError(404, "Not found.");
  return c.json({ ok: true as const, ...(await adminUsers(c.env)) });
});
