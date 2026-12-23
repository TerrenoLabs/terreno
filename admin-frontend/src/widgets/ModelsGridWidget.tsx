import {Box, Card, Heading, IconButton, Spinner, Text} from "@terreno/ui";
import type {Href} from "expo-router";
import {router} from "expo-router";
import React, {memo, useCallback} from "react";
import {shouldSkipOrgScopedAdminQuery} from "../orgs/shouldSkipOrgScopedAdminQuery";
import {useOptionalOrgContext} from "../orgs/useOrgContext";
import type {AdminHomeWidgetProps, AdminModelConfig} from "../types";
import {useAdminModelApi} from "../useAdminModelApi";

interface ModelRowProps {
  model: AdminModelConfig;
  routeBase: string;
}

// Memoized so a home re-render does not re-render every model row.
const ModelRow: React.FC<ModelRowProps> = memo(({model, routeBase}) => {
  const organizationId = useOptionalOrgContext()?.organizationId;
  const skipOrgScopedQuery = shouldSkipOrgScopedAdminQuery({
    organizationId,
    organizationScoped: model.organizationScoped,
  });
  const {useListQuery} = useAdminModelApi(model.routePath, model.name);
  const {data, isLoading} = useListQuery(
    {limit: 1, page: 1},
    {skip: !model.routePath || skipOrgScopedQuery}
  );
  const total = (data as {total?: number} | undefined)?.total;
  const createEnabled = model.permissions?.create !== false;

  const onOpen = useCallback((): void => {
    const prefix = routeBase.endsWith("/") ? routeBase.slice(0, -1) : routeBase;
    const href = `${prefix}/${model.name}` as Href;
    router.push(href);
  }, [routeBase, model.name]);

  const onCreate = useCallback((): void => {
    if (!createEnabled) {
      return;
    }
    const prefix = routeBase.endsWith("/") ? routeBase.slice(0, -1) : routeBase;
    router.push(`${prefix}/${model.name}/create` as Href);
  }, [createEnabled, routeBase, model.name]);

  return (
    <Box
      alignItems="center"
      direction="row"
      gap={2}
      paddingY={2}
      testID={`admin-home-models-row-${model.name}`}
    >
      <Box
        accessibilityHint={`View ${model.displayName} list`}
        accessibilityLabel={model.displayName}
        alignItems="center"
        direction="row"
        flex="grow"
        gap={2}
        justifyContent="between"
        minWidth={0}
        onClick={onOpen}
        testID={`admin-home-models-grid-${model.name}`}
      >
        <Text bold>{model.displayName}</Text>
        {isLoading ? (
          <Spinner />
        ) : (
          <Text color="secondaryDark" size="sm" testID={`admin-home-model-count-${model.name}`}>
            {`${total != null ? total : "—"} rows`}
          </Text>
        )}
      </Box>
      {createEnabled ? (
        <IconButton
          accessibilityHint={`Create new ${model.displayName}`}
          accessibilityLabel={`Add ${model.displayName}`}
          iconName="plus"
          onClick={onCreate}
          testID={`admin-home-model-add-${model.name}`}
          tooltipText="Add new"
          variant="secondary"
        />
      ) : null}
    </Box>
  );
});
ModelRow.displayName = "ModelRow";

export const ModelsGridWidget: React.FC<AdminHomeWidgetProps> = ({models, routeBase}) => {
  return (
    <Card padding={4} testID="admin-home-widget-modelsGrid">
      <Heading size="sm">Models</Heading>
      <Box marginTop={2}>
        {models.map((m, index) => (
          <Box borderTop={index === 0 ? undefined : "default"} key={m.name}>
            <ModelRow model={m} routeBase={routeBase} />
          </Box>
        ))}
      </Box>
    </Card>
  );
};
