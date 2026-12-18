/**
 * Route handlers for the CDP power tier and the plain-chrome-API breadth layer.
 *
 * These all run in the service worker: chrome.debugger, chrome.cookies,
 * chrome.browsingData, chrome.declarativeNetRequest and chrome.pageCapture are
 * not available to the offscreen agent host. The handlers are grouped by
 * domain; this module only merges them into the route table.
 */

import { captureRoutes } from "./capture";
import { cdpRoutes } from "./cdp";
import { cookieRoutes } from "./cookies";
import { downloadRoutes } from "./downloads";
import { historyRoutes } from "./history";
import { storageRoutes } from "./storage";
import type { RouteHandler } from "./params";

export const breadthRoutes: Record<string, RouteHandler> = {
  ...cdpRoutes,
  ...cookieRoutes,
  ...historyRoutes,
  ...downloadRoutes,
  ...storageRoutes,
  ...captureRoutes
};
