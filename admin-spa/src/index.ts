export {
  type AdminSpaAppConfig,
  DEFAULT_APP_CONFIG,
  resolveAppConfig,
} from "./appConfig";
export {
  type AdminSpaGateMiddlewareOptions,
  type AdminSpaGateOptions,
  createAdminSpaGate,
} from "./gate";
export {
  AdminSpaServeApp,
  type AdminSpaServeOptions,
  injectBaseGlobal,
  rewriteIndexHtml,
} from "./serve";
