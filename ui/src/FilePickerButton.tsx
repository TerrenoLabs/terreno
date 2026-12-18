import {DateTime} from "luxon";
import React, {useCallback, useState} from "react";
import {Platform} from "react-native";

import {Box} from "./Box";
import {Button} from "./Button";
import type {IconButtonProps} from "./Common";
import {DropdownMenuItem} from "./DropdownMenuItem";
import {DropdownPanel} from "./DropdownPanel";
import {IconButton} from "./IconButton";

export interface SelectedFile {
  mimeType: string;
  name: string;
  /** The file's size in bytes, when the picker reports it. */
  size?: number;
  uri: string;
}

const DEFAULT_DOCUMENT_TYPES = ["application/pdf", "text/plain", "text/csv", "application/json"];

export interface FilePickerButtonProps {
  /** Accessible label of the icon trigger. Defaults to "Attach file". */
  accessibilityLabel?: string;
  disabled?: boolean;
  /**
   * Offer Take Photo. Defaults to false. Native asks for camera permission and opens the camera;
   * web opens a file input with `capture="environment"`, which phones open as the rear camera
   * and desktop browsers treat as a normal image file dialog.
   */
  includeCamera?: boolean;
  /**
   * The MIME types the document picker offers. Defaults to PDF, text, CSV, and JSON. An empty list
   * hides Document, so the button opens the photo library directly.
   */
  documentTypes?: string[];
  /**
   * Offer Photo Library. Defaults to true. When false, the button opens the document picker
   * directly.
   */
  includeImages?: boolean;
  /**
   * When set, every picked image except a GIF is re-encoded on the device as a JPEG (quality
   * 0.8), scaled down so its longest side is at most this many pixels. Smaller images are never
   * upscaled. Re-encoding also converts HEIC to JPEG and drops EXIF metadata, including GPS
   * location. The file comes back as `image/jpeg` with a `.jpg` name; on web its `uri` stays a
   * `data:` URL. If re-encoding fails, the original file is returned unchanged.
   */
  maxImageDimension?: number;
  multiple?: boolean;
  /** Called with a user-facing message when a pick cannot start, such as a denied camera permission. */
  onError?: (message: string) => void;
  onFilesSelected: (files: SelectedFile[]) => void;
  testID?: string;
  /** Shows a labelled button, such as "Choose files", instead of the paperclip icon. */
  text?: string;
  /** Icon of the trigger. Defaults to `paperclip`. */
  iconName?: IconButtonProps["iconName"];
  /** Variant of the icon trigger, to match neighbouring icon buttons. Defaults to `primary`. */
  iconVariant?: IconButtonProps["variant"];
}

const CAMERA_PERMISSION_MESSAGE = "Camera permission is needed to take a photo.";
const JPEG_QUALITY = 0.8;

const toJpegName = (name: string): string => `${name.replace(/\.[^./]*$/, "")}.jpg`;

/** Decoded byte length of a base64 string, from its length and padding. */
const base64ByteLength = (base64: string): number => {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
};

/**
 * Scales an image down to `maxDimension` on its longest side and re-encodes it as JPEG. Returns
 * the original file when it is not a re-encodable image or when manipulation fails.
 */
const prepareImage = async ({
  file,
  maxDimension,
}: {
  file: SelectedFile;
  maxDimension: number;
}): Promise<SelectedFile> => {
  if (!file.mimeType.startsWith("image/") || file.mimeType === "image/gif") {
    return file;
  }
  // Every native handle is released in the outer finally, whichever step throws.
  const shared: Array<{release: () => void} | undefined> = [];
  try {
    const {ImageManipulator, SaveFormat} = await import("expo-image-manipulator");
    const isWeb = Platform.OS === "web";
    const probeContext = ImageManipulator.manipulate(file.uri);
    shared.push(probeContext);
    const probe = await probeContext.renderAsync();
    shared.push(probe);
    const longestSide = Math.max(probe.width, probe.height);
    let image = probe;
    if (longestSide > maxDimension) {
      const resizeContext = ImageManipulator.manipulate(file.uri).resize(
        probe.width >= probe.height ? {width: maxDimension} : {height: maxDimension}
      );
      shared.push(resizeContext);
      image = await resizeContext.renderAsync();
      shared.push(image);
    }
    const saved = await image.saveAsync({
      base64: isWeb,
      compress: JPEG_QUALITY,
      format: SaveFormat.JPEG,
    });
    if (isWeb && !saved.base64) {
      throw new Error("Re-encoded image has no base64 data");
    }
    return {
      mimeType: "image/jpeg",
      name: toJpegName(file.name),
      ...(saved.base64 ? {size: base64ByteLength(saved.base64)} : {}),
      uri: isWeb ? `data:image/jpeg;base64,${saved.base64}` : saved.uri,
    };
  } catch (error) {
    // Never log the error message, uri or file name: native errors embed the file path, and
    // either can identify a patient.
    console.warn("Failed to prepare a picked image; keeping the original", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return file;
  } finally {
    for (const handle of new Set(shared)) {
      handle?.release();
    }
  }
};

const readFileAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = (): void => reject(reader.error ?? new Error("Failed to read file"));
    reader.onload = (): void => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });

/**
 * Opens the browser file dialog. Must run synchronously inside the press handler: browsers
 * only open a file input from a trusted user gesture, which an awaited import would lose.
 * Files resolve as `data:` URLs so they outlive the page, unlike `blob:` object URLs.
 */
const pickFilesOnWeb = ({
  accept,
  capture,
  multiple,
}: {
  accept: string;
  capture?: string;
  multiple: boolean;
}): Promise<SelectedFile[]> =>
  new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    if (capture) {
      input.setAttribute("capture", capture);
    }
    input.style.display = "none";
    const cleanup = (): void => {
      input.remove();
    };
    input.addEventListener("change", async () => {
      const files = Array.from(input.files ?? []);
      cleanup();
      try {
        const selected = await Promise.all(
          files.map(async (file) => ({
            mimeType: file.type || "application/octet-stream",
            name: file.name,
            ...(file.size === undefined ? {} : {size: file.size}),
            uri: await readFileAsDataUrl(file),
          }))
        );
        resolve(selected);
      } catch (error) {
        console.warn("Failed to read selected files", error);
        resolve([]);
      }
    });
    input.addEventListener("cancel", () => {
      cleanup();
      resolve([]);
    });
    document.body.appendChild(input);
    input.click();
  });

export const FilePickerButton = ({
  accessibilityLabel = "Attach file",
  disabled = false,
  documentTypes = DEFAULT_DOCUMENT_TYPES,
  includeCamera = false,
  iconName = "paperclip",
  iconVariant,
  includeImages = true,
  maxImageDimension,
  multiple = false,
  onError,
  onFilesSelected,
  testID,
  text,
}: FilePickerButtonProps): React.ReactElement => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const includeDocuments = documentTypes.length > 0;
  const sourceCount = [includeImages, includeCamera, includeDocuments].filter(Boolean).length;
  const triggerTestID = testID ?? "file-picker-button";

  const deliverFiles = useCallback(
    async (files: SelectedFile[]): Promise<void> => {
      if (files.length === 0) {
        return;
      }
      if (maxImageDimension === undefined) {
        onFilesSelected(files);
        return;
      }
      const prepared = await Promise.all(
        files.map((file) => prepareImage({file, maxDimension: maxImageDimension}))
      );
      onFilesSelected(prepared);
    },
    [maxImageDimension, onFilesSelected]
  );

  const handleWebPick = useCallback(
    async ({accept, capture}: {accept: string; capture?: string}): Promise<void> => {
      const files = await pickFilesOnWeb({accept, capture, multiple});
      await deliverFiles(files);
    },
    [deliverFiles, multiple]
  );

  const handlePickImage = useCallback(async (): Promise<void> => {
    setIsMenuOpen(false);
    if (Platform.OS === "web") {
      await handleWebPick({accept: "image/*"});
      return;
    }
    const ImagePicker = await import("expo-image-picker");
    const result = await ImagePicker.launchImageLibraryAsync({
      allowsMultipleSelection: multiple,
      mediaTypes: ["images"],
      quality: 0.8,
    });

    if (!result.canceled && result.assets.length > 0) {
      const files: SelectedFile[] = result.assets.map((asset) => ({
        mimeType: asset.mimeType ?? "image/jpeg",
        name: asset.fileName ?? `image-${DateTime.now().toMillis()}.jpg`,
        ...(asset.fileSize === undefined ? {} : {size: asset.fileSize}),
        uri: asset.uri,
      }));
      await deliverFiles(files);
    }
  }, [deliverFiles, handleWebPick, multiple]);

  const handleTakePhoto = useCallback(async (): Promise<void> => {
    setIsMenuOpen(false);
    if (Platform.OS === "web") {
      await handleWebPick({accept: "image/*", capture: "environment"});
      return;
    }
    const ImagePicker = await import("expo-image-picker");
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      onError?.(CAMERA_PERMISSION_MESSAGE);
      return;
    }
    const result = await ImagePicker.launchCameraAsync({mediaTypes: ["images"], quality: 0.8});

    if (!result.canceled && result.assets.length > 0) {
      const files: SelectedFile[] = result.assets.map((asset) => ({
        mimeType: asset.mimeType ?? "image/jpeg",
        name: asset.fileName ?? `photo-${DateTime.now().toMillis()}.jpg`,
        ...(asset.fileSize === undefined ? {} : {size: asset.fileSize}),
        uri: asset.uri,
      }));
      await deliverFiles(files);
    }
  }, [deliverFiles, handleWebPick, onError]);

  const handlePickDocument = useCallback(async (): Promise<void> => {
    setIsMenuOpen(false);
    if (Platform.OS === "web") {
      await handleWebPick({accept: documentTypes.join(",")});
      return;
    }
    const DocumentPicker = await import("expo-document-picker");
    const result = await DocumentPicker.getDocumentAsync({multiple, type: documentTypes});

    if (!result.canceled && result.assets.length > 0) {
      const files: SelectedFile[] = result.assets.map((asset) => ({
        mimeType: asset.mimeType ?? "application/octet-stream",
        name: asset.name,
        ...(asset.size === undefined ? {} : {size: asset.size}),
        uri: asset.uri,
      }));
      await deliverFiles(files);
    }
  }, [deliverFiles, documentTypes, handleWebPick, multiple]);

  // With one source (or none), the button opens it directly; the browser needs the file input
  // opened synchronously inside this press handler.
  const handleOpen = useCallback((): void => {
    if (includeImages) {
      void handlePickImage();
      return;
    }
    if (includeCamera) {
      void handleTakePhoto();
      return;
    }
    void handlePickDocument();
  }, [handlePickDocument, handlePickImage, handleTakePhoto, includeCamera, includeImages]);

  const renderTriggerButton = (onClick: () => void): React.ReactElement =>
    text === undefined ? (
      <IconButton
        accessibilityLabel={accessibilityLabel}
        disabled={disabled}
        iconName={iconName}
        onClick={onClick}
        testID={triggerTestID}
        variant={iconVariant}
      />
    ) : (
      <Button
        disabled={disabled}
        iconName={iconName}
        onClick={onClick}
        testID={triggerTestID}
        text={text}
        variant="outline"
      />
    );

  if (sourceCount <= 1) {
    return renderTriggerButton(handleOpen);
  }

  return (
    <DropdownPanel
      align="auto"
      isOpen={isMenuOpen}
      onOpenChange={setIsMenuOpen}
      renderTrigger={({toggle}) => renderTriggerButton(toggle)}
      showActionButtons={false}
      testID={`${triggerTestID}-menu`}
      width={200}
    >
      <Box gap={1}>
        {includeImages ? (
          <DropdownMenuItem
            iconName="image"
            label="Photo Library"
            onClick={handlePickImage}
            testID={`${triggerTestID}-photo`}
          />
        ) : null}
        {includeCamera ? (
          <DropdownMenuItem
            iconName="camera"
            label="Take Photo"
            onClick={handleTakePhoto}
            testID={`${triggerTestID}-camera`}
          />
        ) : null}
        {includeDocuments ? (
          <DropdownMenuItem
            iconName="file"
            label="Document"
            onClick={handlePickDocument}
            testID={`${triggerTestID}-document`}
          />
        ) : null}
      </Box>
    </DropdownPanel>
  );
};
