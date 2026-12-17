import React, {useCallback, useState} from "react";
import {FilePickerButton, type SelectedFile} from "./FilePickerButton";
import {FileViewer} from "./FileViewer";

export const fileViewerTypes = [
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
        documentTypes={fileViewerTypes}
        includeImages={false}
        multiple={false}
        onFilesSelected={select}
        text="View a file"
      />
      {file && <FileViewer file={file} onDismiss={dismiss} />}
    </>
  );
};
