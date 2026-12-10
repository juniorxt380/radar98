import { Route as IndexRoute } from "./routes/index";
import { createRootRoute, Outlet } from "@tanstack/react-router";
const rootRoute = createRootRoute({ component: () => <Outlet /> });
IndexRoute.options.getParentRoute = () => rootRoute;
IndexRoute.options.path = "/";
export const routeTree = rootRoute.addChildren([IndexRoute]);