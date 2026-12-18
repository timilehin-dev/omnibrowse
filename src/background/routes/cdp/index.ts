// Barrel for the CDP routes.

import type { RouteHandler } from "../params";
import { cdpInputRoutes } from "./input";
import { cdpPageRoutes } from "./page";
import { cdpNetRoutes } from "./net";

export const cdpRoutes: Record<string, RouteHandler> = {
  ...cdpInputRoutes,
  ...cdpPageRoutes,
  ...cdpNetRoutes
};
