import {router} from "expo-router";
import React, {useCallback} from "react";
import {AdminScreenPage} from "../../AdminScreenPage";
import type {AdminScreenWidgetProps} from "../../types";
import {HarnessRuns} from "./HarnessRuns";

/** Admin custom screen `harness-runs` (group "AI Harness") contributed by `HarnessApp`. */
export const HarnessRunsScreenWidget: React.FC<AdminScreenWidgetProps> = ({routeBase}) => {
  const prefix = (routeBase ?? "").replace(/\/$/, "");
  // Traces live on the observability screen next to this one in the admin sidebar.
  const handleOpenTrace = useCallback(
    (traceId: string): void => {
      router.push(`${prefix}/ai-trace-detail?id=${encodeURIComponent(traceId)}`);
    },
    [prefix]
  );

  return (
    <AdminScreenPage
      backHref={routeBase || "/admin"}
      color="transparent"
      maxWidth="100%"
      padding={4}
      title="Runs"
    >
      <HarnessRuns onOpenTrace={handleOpenTrace} showHeading={false} />
    </AdminScreenPage>
  );
};
