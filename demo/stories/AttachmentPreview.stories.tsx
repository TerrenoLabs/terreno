import {AttachmentPreview, Box, FilePickerButton, type SelectedFile, Text} from "@terreno/ui";
import type React from "react";
import {useCallback, useState} from "react";
import {Platform} from "react-native";

const SAMPLE: SelectedFile[] = [
  {mimeType: "text/plain", name: "notes.txt", uri: "data:text/plain;base64,SGVsbG8gVGVycmVubyE="},
];

export const AttachmentPreviewDemo: React.FC = (): React.ReactElement => {
  const [attachments, setAttachments] = useState(Platform.OS === "web" ? SAMPLE : []);
  const onRemove = useCallback((index: number): void => {
    setAttachments((current) => current.filter((_, i) => i !== index));
  }, []);
  return (
    <Box gap={2}>
      <FilePickerButton
        documentTypes={[
          "application/pdf",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "text/*",
          "image/*",
          "application/json",
        ]}
        includeImages={false}
        onFilesSelected={setAttachments}
        text="Choose files"
      />
      <AttachmentPreview attachments={attachments} onRemove={onRemove} />
    </Box>
  );
};

export const AttachmentPreviewEmpty: React.FC = (): React.ReactElement => {
  const onRemove = useCallback((): void => {}, []);
  return (
    <Box>
      <AttachmentPreview attachments={[]} onRemove={onRemove} />
      <Text>Empty list renders nothing.</Text>
    </Box>
  );
};
