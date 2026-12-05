import {AdminScreenPage, type AdminScreenWidgetProps} from "@terreno/admin-frontend";
import {Box, Card, Heading, Link, Text} from "@terreno/ui";
import type React from "react";

const DOC_LINK =
  "https://github.com/TerrenoLabs/terreno/blob/master/docs/how-to/build-admin-screens.md";

interface FeatureMapSection {
  items: string[];
  title: string;
}

const SECTIONS: FeatureMapSection[] = [
  {
    items: [
      "Home and Organizations sit at the top, without a header.",
      "Each feature group (AI Harness, AI Observability, Announcements, App data, Compliance, Developer tools, MCP) is one collapsible section: its screens first, then its models.",
      "Screens lists custom screens without a group (Comms Dashboard, Documents).",
      "Platform holds scripts, migrations, roles, version, audit log, feature flags, jobs and configuration.",
      "Collapsed sections are remembered on this device; every section starts open.",
    ],
    title: "Sidebar",
  },
  {
    items: [
      "This page is a frontend-only screen: one entry on AdminProvider.screens in app/admin/_layout.tsx, with no backend change.",
      "SyncDB Load Lab is declared on the backend (AdminApp.customScreens with adminAccess) because only some admins may open it.",
      "Both land at /admin/<name> and use AdminScreenPage, so the title and back arrow match every other screen.",
    ],
    title: "Custom screens",
  },
  {
    items: [
      "Feature Flags: boolean and choice filters, extended columns, text search, grouping.",
      "Todos: fieldsets, read-only ownerId, title as row link, filters, bulk Mark completed, deletes disabled.",
      "Users: profile and access fieldsets, email read-only on edit, admin filter.",
      'Todos and Users share the "App data" group, so both appear under one heading.',
      "Consent forms and responses: locale and checkbox-list widgets, filters, delete disabled.",
      "Audit log: read-only, filled by onAdminAudit after each mutation.",
    ],
    title: "Models",
  },
];

/**
 * Map of the admin features this example demonstrates. Registered as a frontend-only admin
 * screen, so it needs no backend entry and no link in the product navigation.
 */
export const AdminFeatureMapScreen: React.FC<AdminScreenWidgetProps> = ({routeBase}) => {
  return (
    <AdminScreenPage
      backHref={routeBase}
      color="transparent"
      maxWidth="100%"
      padding={0}
      scroll
      title="Admin feature map"
    >
      <Box direction="column" gap={4} testID="admin-feature-map-screen">
        {SECTIONS.map((section) => (
          <Card key={section.title} padding={4}>
            <Box direction="column" gap={2}>
              <Heading size="md">{section.title}</Heading>
              {section.items.map((item) => (
                <Text key={item} size="sm">{`• ${item}`}</Text>
              ))}
            </Box>
          </Card>
        ))}
        <Link href={DOC_LINK} size="sm" text="How to build admin screens" />
      </Box>
    </AdminScreenPage>
  );
};
