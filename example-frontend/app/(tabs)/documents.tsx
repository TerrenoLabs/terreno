import {AdminProvider, ConsentHistory, DocumentStorageBrowser} from "@terreno/admin-frontend";
import {useSession} from "@terreno/syncdb/auth";
import {baseUrl} from "@terreno/syncdb/config";
import {useFeatureFlags} from "@terreno/syncdb/flags";
import {Box, SegmentedControl} from "@terreno/ui";
import {router, useLocalSearchParams} from "expo-router";
import type React from "react";
import {useCallback, useMemo} from "react";
import {Platform} from "react-native";
import {useSafeAreaInsets} from "react-native-safe-area-context";

import {DocumentsPdfSection} from "@/components/DocumentsPdfSection";
import {SigningSection} from "@/components/SigningSection";
import {fileUploadsEnabledFromFlags} from "@/lib/fileUploads";
import {getAdminAuthHeaders} from "@/store/syncdb";

// Section order drives both the segmented control labels and the `section` query param.
const SECTIONS = [
  {key: "files", label: "Files"},
  {key: "consents", label: "Consents"},
  {key: "pdf", label: "PDF"},
  {key: "signing", label: "Signing"},
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

// Signing is a web-only owner surface; native route parameters never reach it.
const sectionsFor = (): readonly (typeof SECTIONS)[number][] =>
  SECTIONS.filter((s) => s.key !== "signing" || Platform.OS === "web");

const sectionIndexFor = (
  section: string | string[] | undefined,
  sections: readonly (typeof SECTIONS)[number][]
): number => {
  const value = Array.isArray(section) ? section[0] : section;
  const index = sections.findIndex((s) => s.key === value);
  return index === -1 ? 0 : index;
};

const DocumentsScreen: React.FC = () => {
  const insets = useSafeAreaInsets();
  const {section} = useLocalSearchParams<{section?: string | string[]}>();
  const sections = useMemo(() => sectionsFor(), []);
  const selectedIndex = sectionIndexFor(section, sections);
  const selectedKey: SectionKey = sections[selectedIndex].key;
  const {userId} = useSession();
  const {flags, isLoading} = useFeatureFlags({
    // The root OpenFeatureBridge refetches the shared flag query on socket pushes.
    skip: !userId,
    socket: null,
    userId,
  });
  const allowUpload = fileUploadsEnabledFromFlags({flags, isLoading});

  const handleSectionChange = useCallback(
    (index: number): void => {
      router.setParams({section: sections[index].key});
    },
    [sections]
  );

  const handleSettingsPress = useCallback((): void => {
    router.push("/gcs-settings");
  }, []);

  return (
    <Box flex="grow" testID="documents-screen">
      <Box
        alignItems="center"
        // Theme padding cannot include the safe-area inset, so top padding is inline.
        dangerouslySetInlineStyle={{__style: {paddingTop: insets.top + 16}}}
        paddingX={4}
        paddingY={4}
      >
        <Box maxWidth={480} width="100%">
          <SegmentedControl
            items={sections.map((s) => s.label)}
            onChange={handleSectionChange}
            selectedIndex={selectedIndex}
            size="lg"
            testID="documents-section-control"
          />
        </Box>
      </Box>
      {/* Bind the reused admin-frontend screens to the backend origin and Bearer session. */}
      <AdminProvider apiOrigin={baseUrl} getAuthHeaders={getAdminAuthHeaders}>
        <Box flex="grow">
          {selectedKey === "files" && (
            <DocumentStorageBrowser
              allowUpload={allowUpload}
              backButton={false}
              basePath="/documents"
              onSettingsPress={handleSettingsPress}
              title="Files"
            />
          )}
          {selectedKey === "consents" && <ConsentHistory />}
          {selectedKey === "pdf" && <DocumentsPdfSection />}
          {selectedKey === "signing" && <SigningSection allowUpload={allowUpload} />}
        </Box>
      </AdminProvider>
    </Box>
  );
};

export default DocumentsScreen;
