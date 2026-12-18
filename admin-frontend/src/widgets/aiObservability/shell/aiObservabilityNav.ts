import type {AdminBreadcrumbSegment} from "../../../AdminBreadcrumbs";

export type ObservabilityActionFlags = Record<string, boolean>;

export type ObservabilityPermissionsPayload = Record<string, ObservabilityActionFlags>;

export interface ObservabilityStatusPayload {
  localOn: boolean;
  permissions?: ObservabilityPermissionsPayload;
  playgroundAi?: {
    source: "request-key" | "server" | "unavailable";
  };
  plugins: {capabilities: string[]; id: string}[];
  primaries: {
    datasets: string;
    experiments: string;
    prompts: string;
    reviewQueue: string;
  };
}

export interface AiObservabilityScreenMeta {
  leaf: string;
  section: string;
  title: string;
}

const AI_OBSERVABILITY_GROUP = "AI Observability";

// List screens end the trail at their section; the page title already names them.
const LIST_LEAVES = new Set(["Library", "List", "Queue"]);

export const AI_OBSERVABILITY_SCREENS: Record<string, AiObservabilityScreenMeta> = {
  "ai-dataset-detail": {leaf: "Detail", section: "Datasets", title: "Dataset"},
  "ai-dataset-item": {leaf: "Expected output", section: "Datasets", title: "Expected output"},
  "ai-datasets": {leaf: "List", section: "Datasets", title: "Datasets"},
  "ai-evaluator-detail": {leaf: "Detail", section: "Evaluators", title: "Evaluator"},
  "ai-evaluator-new": {leaf: "New", section: "Evaluators", title: "New evaluator"},
  "ai-evaluators": {leaf: "List", section: "Evaluators", title: "Evaluators"},
  "ai-experiment-new": {leaf: "New", section: "Experiments", title: "New experiment"},
  "ai-experiment-results": {leaf: "Results", section: "Experiments", title: "Experiment results"},
  "ai-experiments": {leaf: "List", section: "Experiments", title: "Experiments"},
  "ai-prompt-editor": {leaf: "Detail", section: "Prompts", title: "Prompt detail"},
  "ai-prompts": {leaf: "Library", section: "Prompts", title: "Prompts"},
  "ai-review": {leaf: "Queue", section: "Review", title: "Review queue"},
  "ai-review-batch": {leaf: "Batch", section: "Review", title: "Review batch"},
  "ai-review-batches": {leaf: "Batches", section: "Review", title: "Review batches"},
  "ai-review-item": {leaf: "Item", section: "Review", title: "Review item"},
  "ai-session-detail": {leaf: "Detail", section: "Sessions", title: "Session"},
  "ai-sessions": {leaf: "List", section: "Sessions", title: "Sessions"},
  "ai-trace-detail": {leaf: "Detail", section: "Traces", title: "Trace"},
  "ai-traces": {leaf: "List", section: "Traces", title: "Traces"},
};

export const unwrapObservabilityStatus = (raw: unknown): ObservabilityStatusPayload | undefined => {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const nested = record.data;
  if (nested && typeof nested === "object" && "localOn" in nested) {
    return nested as ObservabilityStatusPayload;
  }
  if ("localOn" in record) {
    return record as unknown as ObservabilityStatusPayload;
  }
  return undefined;
};

/** Quiet status line for the chrome: whether the local observability plugin is on. */
export const formatObservabilityStatusChip = (status: ObservabilityStatusPayload): string => {
  return status.localOn ? "Local observability on" : "Local observability off";
};

const sectionHref = (section: string, routeBase: string): string => {
  const prefix = routeBase.endsWith("/") ? routeBase.slice(0, -1) : routeBase;
  if (section === "Prompts") {
    return `${prefix}/ai-prompts`;
  }
  if (section === "Traces") {
    return `${prefix}/ai-traces`;
  }
  if (section === "Sessions") {
    return `${prefix}/ai-sessions`;
  }
  if (section === "Evaluators") {
    return `${prefix}/ai-evaluators`;
  }
  if (section === "Datasets") {
    return `${prefix}/ai-datasets`;
  }
  if (section === "Experiments") {
    return `${prefix}/ai-experiments`;
  }
  return `${prefix}/ai-review`;
};

export const buildAiObservabilityBreadcrumbs = ({
  leafLabel,
  routeBase,
  screenName,
}: {
  /** Replaces the screen's static last crumb, e.g. with a record id. */
  leafLabel?: string;
  routeBase: string;
  screenName: string;
}): AdminBreadcrumbSegment[] => {
  const meta = AI_OBSERVABILITY_SCREENS[screenName];
  const adminHref = routeBase || "/";
  if (!meta) {
    return [{href: adminHref, label: "Admin"}, {label: AI_OBSERVABILITY_GROUP}];
  }
  const sectionCrumb = {href: sectionHref(meta.section, routeBase), label: meta.section};
  if (LIST_LEAVES.has(meta.leaf)) {
    return [
      {href: adminHref, label: "Admin"},
      {label: AI_OBSERVABILITY_GROUP},
      {label: meta.section},
    ];
  }
  return [
    {href: adminHref, label: "Admin"},
    {label: AI_OBSERVABILITY_GROUP},
    sectionCrumb,
    {label: leafLabel ?? meta.leaf},
  ];
};
