import { Route as IndexRoute } from "./routes/index";
import { Route as HistorialRoute } from "./routes/historial";
import { createRootRoute, Outlet } from "@tanstack/react-router";
const rootRoute = createRootRoute({ component: () => <Outlet /> });
IndexRoute.options.getParentRoute = () => rootRoute;
IndexRoute.options.path = "/";
HistorialRoute.options.getParentRoute = () => rootRoute;
HistorialRoute.options.path = "/historial";
export const routeTree = rootRoute.addChildren([IndexRoute, HistorialRoute]);
