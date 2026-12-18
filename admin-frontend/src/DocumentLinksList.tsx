import {Box, Button, Heading, Spinner, Text} from "@terreno/ui";
import React, {useCallback, useState} from "react";
import {Pressable} from "react-native";

import {DocumentLinkDetail, formatLinkTime, StatusBadge} from "./DocumentLinkDetail";
import {readLinkError} from "./documentLinkFormParts";
import {type DocumentLinkRow, LINKS_PAGE_SIZE, useDocumentLinksApi} from "./useDocumentLinksApi";

interface DocumentLinksListProps {
  basePath: string;
}

const usedLabel = (link: DocumentLinkRow): string => {
  if (link.kind === "request") {
    return `${link.filesReceived}/${link.maxFiles ?? "∞"}`;
  }
  return `${link.downloadCount}/${link.maxDownloads ?? "∞"}`;
};

export const DocumentLinksList: React.FC<DocumentLinksListProps> = ({basePath}) => {
  const {useLinksQuery} = useDocumentLinksApi(basePath);
  const [page, setPage] = useState(1);
  const {data, error, isError, isLoading} = useLinksQuery(page);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A revoke response is shown at once, ahead of the list's refetch.
  const [revoked, setRevoked] = useState<Record<string, DocumentLinkRow>>({});

  const handleRevoked = useCallback((link: DocumentLinkRow): void => {
    setRevoked((current) => ({...current, [link._id]: link}));
  }, []);

  const hasNextPage = (data ?? []).length >= LINKS_PAGE_SIZE;
  const links = (data ?? []).map((link) => revoked[link._id] ?? link);
  const selected = links.find((link) => link._id === selectedId);

  if (selected) {
    return (
      <DocumentLinkDetail
        basePath={basePath}
        link={selected}
        onBack={() => setSelectedId(null)}
        onRevoked={handleRevoked}
      />
    );
  }
  if (isLoading) {
    return (
      <Box alignItems="center" padding={4}>
        <Spinner />
      </Box>
    );
  }
  if (isError) {
    return (
      <Box padding={4}>
        <Text color="error">{readLinkError(error).title ?? "Could not load links"}</Text>
      </Box>
    );
  }
  if (links.length === 0 && page === 1) {
    return (
      <Box alignItems="center" padding={4} testID="links-empty">
        <Text>No links yet</Text>
      </Box>
    );
  }

  return (
    <Box gap={2} padding={4} testID="links-list">
      <Heading size="md">Links</Heading>
      {links.map((link) => {
        return (
          <Pressable
            accessibilityRole="button"
            key={link._id}
            onPress={() => setSelectedId(link._id)}
            testID={`links-row-${link._id}`}
          >
            <Box alignItems="center" direction="row" gap={3} paddingY={2}>
              <Box flex="grow">
                <Text bold skipLinking>
                  {link.kind === "request" ? "Request" : (link.fileName ?? "File")}
                </Text>
                <Text color="secondaryLight" skipLinking>
                  {link.recipientEmail}
                </Text>
              </Box>
              <StatusBadge status={link.status} testID={`links-status-${link._id}`} />
              <Text color="secondaryLight">{formatLinkTime(link.expiresAt)}</Text>
              <Text>{usedLabel(link)}</Text>
            </Box>
          </Pressable>
        );
      })}
      {page > 1 || hasNextPage ? (
        <Box alignItems="center" direction="row" gap={2} justifyContent="center">
          <Button
            disabled={page <= 1}
            onClick={() => setPage((current) => Math.max(1, current - 1))}
            testID="links-prev-page"
            text="Previous"
            variant="muted"
          />
          <Text>{`Page ${page}`}</Text>
          <Button
            disabled={!hasNextPage}
            onClick={() => setPage((current) => current + 1)}
            testID="links-next-page"
            text="Next"
            variant="muted"
          />
        </Box>
      ) : null}
    </Box>
  );
};
