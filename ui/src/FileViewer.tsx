import React, {useCallback, useEffect, useState} from "react";
import {Image, Modal, Platform, ScrollView} from "react-native";
import {SafeAreaView} from "react-native-safe-area-context";
import {Box} from "./Box";
import {Button} from "./Button";
import type {SelectedFile} from "./FilePickerButton";
import {FilePickerButton} from "./FilePickerButton";
import {previewKind, readPreview} from "./filePreview";
import {PdfPreview} from "./PdfPreview";
import {Text} from "./Text";
import {useTheme} from "./Theme";

export interface FileViewerProps {
  file: SelectedFile;
  onDismiss: () => void;
}

const unavailable = "Preview unavailable for this file.";
const Content: React.FC<{file: SelectedFile}> = ({file}) => {
  const [body, setBody] = useState<string>();
  const [failed, setFailed] = useState(false);
  const kind = previewKind(file);
  const fail = useCallback((): void => setFailed(true), []);
  // Ignore reads that finish after the viewer has closed.
  useEffect(() => {
    if (kind !== "text" && kind !== "docx") {
      return;
    }
    let active = true;
    void readPreview(file).then(
      (value) => {
        if (active) {
          setBody(value);
        }
      },
      () => {
        if (active) {
          fail();
        }
      }
    );
    return () => {
      active = false;
    };
  }, [file, kind, fail]);
  if (failed || kind === "unsupported") {
    return <Text>{unavailable}</Text>;
  }
  if (kind === "image") {
    return (
      <Image
        accessibilityLabel={file.name}
        onError={fail}
        resizeMode="contain"
        source={{uri: file.uri}}
        style={{flex: 1}}
      />
    );
  }
  if (kind === "pdf") {
    return <PdfPreview onError={fail} uri={file.uri} />;
  }
  return (
    <ScrollView>
      {kind === "docx" && <Text size="sm">Text preview</Text>}
      <Text>{body === undefined ? "Loading…" : body || "No readable text."}</Text>
    </ScrollView>
  );
};

export const FileViewer: React.FC<FileViewerProps> = ({file, onDismiss}) => {
  const {theme} = useTheme();
  const [error, setError] = useState(false);
  const open = useCallback(async (): Promise<void> => {
    setError(false);
    try {
      if (Platform.OS === "web") {
        const link = document.createElement("a");
        link.href = file.uri;
        link.download = file.name;
        link.click();
      } else if (Platform.OS === "android") {
        const {File} = await import("expo-file-system");
        await new File(file.uri).preview({
          mimeType: file.mimeType === "application/octet-stream" ? undefined : file.mimeType,
          title: file.name,
        });
      } else {
        const {shareAsync} = await import("expo-sharing");
        await shareAsync(file.uri, {dialogTitle: "Open with", mimeType: file.mimeType});
      }
    } catch {
      setError(true);
    }
  }, [file]);
  const local =
    Platform.OS === "web" ? file.uri.startsWith("data:") : file.uri.startsWith("file://");
  return (
    <Modal onRequestClose={onDismiss} visible>
      <SafeAreaView style={{backgroundColor: theme.surface.base, flex: 1}}>
        <Box flex="grow" gap={3} padding={4}>
          <Box alignItems="center" direction="row" gap={2}>
            <Box flex="grow">
              <Text truncate>{file.name}</Text>
            </Box>
            <Button onClick={onDismiss} text="Close" variant="ghost" />
          </Box>
          <Box flex="grow">
            {local ? <Content file={file} key={file.uri} /> : <Text>{unavailable}</Text>}
          </Box>
          {error && <Text>Could not open this file externally.</Text>}
          {local && (
            <Button
              onClick={open}
              text={Platform.OS === "web" ? "Download" : "Open externally"}
              variant="outline"
            />
          )}
        </Box>
      </SafeAreaView>
    </Modal>
  );
};

const viewerTypes = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "image/*",
  "text/*",
  "application/json",
];

export const FileViewerButton: React.FC = () => {
  const [file, setFile] = useState<SelectedFile>();
  const select = useCallback(([picked]: SelectedFile[]): void => setFile(picked), []);
  const dismiss = useCallback((): void => setFile(undefined), []);
  return (
    <>
      <FilePickerButton
        documentTypes={viewerTypes}
        includeImages={false}
        multiple={false}
        onFilesSelected={select}
        text="View a file"
      />
      {file && <FileViewer file={file} onDismiss={dismiss} />}
    </>
  );
};
