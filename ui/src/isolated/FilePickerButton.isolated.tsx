import {afterAll, beforeEach, describe, expect, it, mock, spyOn} from "bun:test";
import {fireEvent, waitFor} from "@testing-library/react-native";
import {Platform, Pressable} from "react-native";

// Override the IconButton mock so the onClick fires when pressed.
mock.module("../IconButton", () => ({
  IconButton: ({
    accessibilityLabel,
    disabled,
    onClick,
    testID,
  }: {
    accessibilityLabel?: string;
    disabled?: boolean;
    onClick?: () => void;
    testID?: string;
  }) => (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{disabled}}
      disabled={disabled}
      onPress={onClick}
      testID={testID}
    />
  ),
}));

afterAll(() => {
  mock.module("../IconButton", () => ({
    IconButton: mock(() => null),
  }));
});

import {FilePickerButton, type FilePickerButtonProps, type SelectedFile} from "../FilePickerButton";
import {renderWithTheme} from "../test-utils";

interface PickerAsset {
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  uri: string;
}

interface ImagePickerResult {
  assets: PickerAsset[];
  canceled: boolean;
}

interface SaveOptions {
  base64?: boolean;
  compress?: number;
  format?: string;
}

let libraryResult: ImagePickerResult = {assets: [], canceled: true};
let cameraResult: ImagePickerResult = {assets: [], canceled: true};
let cameraGranted = true;
const launchImageLibraryAsync = mock(async (): Promise<ImagePickerResult> => libraryResult);
const launchCameraAsync = mock(
  async (_options: unknown): Promise<ImagePickerResult> => cameraResult
);
const requestCameraPermissionsAsync = mock(
  async (): Promise<{granted: boolean}> => ({
    granted: cameraGranted,
  })
);
const getDocumentAsync = mock(async () => ({
  assets: [{mimeType: "image/png", name: "scan.png", uri: "file:///scan.png"}],
  canceled: false,
}));

mock.module("expo-image-picker", () => ({
  launchCameraAsync,
  launchImageLibraryAsync,
  requestCameraPermissionsAsync,
}));
mock.module("expo-document-picker", () => ({getDocumentAsync}));

// A fake image manipulator: the source image has `sourceSize`, resize scales it proportionally.
let sourceSize = {height: 3000, width: 4000};
let renderError: Error | undefined;
let resizeRenderError: Error | undefined;
let omitBase64 = false;
const resizeCalls: Array<{height?: number; width?: number}> = [];
const manipulatedUris: string[] = [];
const saveCalls: SaveOptions[] = [];
const releaseCalls = mock(() => {});

const makeImageRef = (size: {height: number; width: number}) => ({
  height: size.height,
  release: releaseCalls,
  saveAsync: async (options: SaveOptions) => {
    saveCalls.push(options);
    return {
      base64: options.base64 && !omitBase64 ? "/9j/AA==" : undefined,
      height: size.height,
      uri: "file:///manipulated.jpg",
      width: size.width,
    };
  },
  width: size.width,
});

const manipulate = (uri: string) => {
  manipulatedUris.push(uri);
  let size = {...sourceSize};
  const context = {
    release: releaseCalls,
    renderAsync: async () => {
      if (renderError) {
        throw renderError;
      }
      if (resizeRenderError && resizeCalls.length > 0) {
        throw resizeRenderError;
      }
      return makeImageRef(size);
    },
    resize: (target: {height?: number; width?: number}) => {
      resizeCalls.push(target);
      const scale = target.width
        ? target.width / size.width
        : (target.height ?? size.height) / size.height;
      size = {height: Math.round(size.height * scale), width: Math.round(size.width * scale)};
      return context;
    },
  };
  return context;
};

mock.module("expo-image-manipulator", () => ({
  ImageManipulator: {manipulate},
  SaveFormat: {JPEG: "jpeg", PNG: "png", WEBP: "webp"},
}));

const renderPicker = (
  props: Partial<FilePickerButtonProps> = {}
): {files: SelectedFile[][]; view: ReturnType<typeof renderWithTheme>} => {
  const files: SelectedFile[][] = [];
  const view = renderWithTheme(
    <FilePickerButton onFilesSelected={(selected) => files.push(selected)} {...props} />
  );
  return {files, view};
};

interface FakeInput {
  accept: string;
  addEventListener: (event: string, handler: () => void) => void;
  attributes: Record<string, string>;
  click: ReturnType<typeof mock>;
  files: Array<{name: string; size?: number; type: string}>;
  multiple: boolean;
  remove: ReturnType<typeof mock>;
  setAttribute: (name: string, value: string) => void;
  style: {display: string};
  type: string;
}

type Rendered = ReturnType<typeof renderPicker>;

/**
 * Renders the picker (and opens its dropdown when `openMenu`) natively, then runs `run` with
 * Platform.OS "web" and a fake document/FileReader, then restores them.
 */
const withWeb = async ({
  dataUrl,
  openMenu = true,
  pickedFiles,
  props,
  run,
}: {
  dataUrl: string;
  openMenu?: boolean;
  pickedFiles: FakeInput["files"];
  props: Partial<FilePickerButtonProps>;
  run: (args: {
    input: FakeInput;
    listeners: Record<string, () => void | Promise<void>>;
    rendered: Rendered;
  }) => Promise<void>;
}): Promise<void> => {
  const rendered = renderPicker(props);
  if (openMenu) {
    fireEvent.press(rendered.view.getByTestId("file-picker-button"));
  }
  const listeners: Record<string, () => void | Promise<void>> = {};
  const input: FakeInput = {
    accept: "",
    addEventListener: (event, handler) => {
      listeners[event] = handler;
    },
    attributes: {},
    click: mock(() => {}),
    files: pickedFiles,
    multiple: false,
    remove: mock(() => {}),
    setAttribute: (name, value) => {
      input.attributes[name] = value;
    },
    style: {display: ""},
    type: "",
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  const originalDocument = globals.document;
  const originalFileReader = globals.FileReader;
  const originalOS = Platform.OS;
  globals.document = {
    body: {appendChild: mock(() => {})},
    createElement: (): FakeInput => input,
  };
  globals.FileReader = class {
    onerror: (() => void) | null = null;
    onload: (() => void) | null = null;
    result = dataUrl;
    readAsDataURL(): void {
      this.onload?.();
    }
  };
  Platform.OS = "web";
  try {
    await run({input, listeners, rendered});
  } finally {
    Platform.OS = originalOS;
    globals.document = originalDocument;
    globals.FileReader = originalFileReader;
  }
};

describe("FilePickerButton camera and image preparation", () => {
  beforeEach(() => {
    libraryResult = {assets: [], canceled: true};
    cameraResult = {assets: [], canceled: true};
    cameraGranted = true;
    sourceSize = {height: 3000, width: 4000};
    renderError = undefined;
    omitBase64 = false;
    resizeCalls.length = 0;
    manipulatedUris.length = 0;
    saveCalls.length = 0;
    releaseCalls.mockClear();
    launchImageLibraryAsync.mockClear();
    launchCameraAsync.mockClear();
    requestCameraPermissionsAsync.mockClear();
    getDocumentAsync.mockClear();
  });

  it("shows Take Photo only when includeCamera is set", () => {
    const without = renderPicker();
    fireEvent.press(without.view.getByTestId("file-picker-button"));
    expect(without.view.queryByTestId("file-picker-button-camera")).toBeNull();

    const withCamera = renderPicker({includeCamera: true});
    fireEvent.press(withCamera.view.getByTestId("file-picker-button"));
    expect(withCamera.view.getByTestId("file-picker-button-photo")).toBeTruthy();
    expect(withCamera.view.getByTestId("file-picker-button-camera")).toBeTruthy();
    expect(withCamera.view.getByTestId("file-picker-button-document")).toBeTruthy();
    expect(withCamera.view.getByText("Take Photo")).toBeTruthy();
  });

  it("shows a dropdown for camera plus documents without the photo library", () => {
    const {view} = renderPicker({includeCamera: true, includeImages: false});
    fireEvent.press(view.getByTestId("file-picker-button"));
    expect(view.queryByTestId("file-picker-button-photo")).toBeNull();
    expect(view.getByTestId("file-picker-button-camera")).toBeTruthy();
    expect(view.getByTestId("file-picker-button-document")).toBeTruthy();
  });

  it("opens the camera directly when it is the only source", async () => {
    cameraResult = {assets: [{uri: "file:///shot"}], canceled: false};
    const {files, view} = renderPicker({
      documentTypes: [],
      includeCamera: true,
      includeImages: false,
    });
    fireEvent.press(view.getByTestId("file-picker-button"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(launchImageLibraryAsync).not.toHaveBeenCalled();
    expect(getDocumentAsync).not.toHaveBeenCalled();
  });

  it("reports a denied camera permission and does not launch the camera", async () => {
    cameraGranted = false;
    const onError = mock((_message: string) => {});
    const {files, view} = renderPicker({includeCamera: true, onError});
    fireEvent.press(view.getByTestId("file-picker-button"));
    fireEvent.press(view.getByTestId("file-picker-button-camera"));
    await waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith("Camera permission is needed to take a photo.");
    expect(launchCameraAsync).not.toHaveBeenCalled();
    expect(files).toHaveLength(0);
  });

  it("maps a camera photo to a selected file with a default name", async () => {
    cameraResult = {
      assets: [
        {fileSize: 1234, mimeType: "image/png", uri: "file:///shot.png"},
        {fileName: "named.jpg", uri: "file:///named"},
      ],
      canceled: false,
    };
    const {files, view} = renderPicker({includeCamera: true});
    fireEvent.press(view.getByTestId("file-picker-button"));
    fireEvent.press(view.getByTestId("file-picker-button-camera"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(requestCameraPermissionsAsync).toHaveBeenCalledTimes(1);
    expect(launchCameraAsync).toHaveBeenCalledWith({mediaTypes: ["images"], quality: 0.8});
    expect(files[0][0].name).toMatch(/^photo-\d+\.jpg$/);
    expect(files[0][0]).toMatchObject({mimeType: "image/png", size: 1234, uri: "file:///shot.png"});
    expect(files[0][1]).toEqual({mimeType: "image/jpeg", name: "named.jpg", uri: "file:///named"});
    expect(manipulatedUris).toHaveLength(0);
  });

  it("does nothing when the camera is cancelled", async () => {
    const {files, view} = renderPicker({includeCamera: true});
    fireEvent.press(view.getByTestId("file-picker-button"));
    fireEvent.press(view.getByTestId("file-picker-button-camera"));
    await waitFor(() => expect(launchCameraAsync).toHaveBeenCalledTimes(1));
    expect(files).toHaveLength(0);
  });

  it("opens a web camera input with image/* and capture=environment", async () => {
    await withWeb({
      dataUrl: "data:image/jpeg;base64,AAAA",
      pickedFiles: [{name: "shot.jpg", size: 3, type: "image/jpeg"}],
      props: {includeCamera: true},
      run: async ({input, listeners, rendered: {files, view}}) => {
        fireEvent.press(view.getByTestId("file-picker-button-camera"));
        // The input opens synchronously inside the press handler.
        expect(input.click).toHaveBeenCalledTimes(1);
        expect(input.accept).toBe("image/*");
        expect(input.attributes.capture).toBe("environment");
        await listeners.change?.();
        await waitFor(() => expect(files).toHaveLength(1));
        expect(files[0]).toEqual([
          {mimeType: "image/jpeg", name: "shot.jpg", size: 3, uri: "data:image/jpeg;base64,AAAA"},
        ]);
        expect(requestCameraPermissionsAsync).not.toHaveBeenCalled();
      },
    });
  });

  it("does not set capture on the web photo library input", async () => {
    await withWeb({
      dataUrl: "data:image/png;base64,AAAA",
      pickedFiles: [],
      props: {includeCamera: true},
      run: async ({input, rendered: {view}}) => {
        fireEvent.press(view.getByTestId("file-picker-button-photo"));
        expect(input.accept).toBe("image/*");
        expect(input.attributes.capture).toBeUndefined();
      },
    });
  });

  it("scales a landscape image to the max width and re-encodes it as JPEG", async () => {
    libraryResult = {
      assets: [{fileName: "IMG_1.HEIC", fileSize: 9000, mimeType: "image/heic", uri: "file:///a"}],
      canceled: false,
    };
    const {files, view} = renderPicker({documentTypes: [], maxImageDimension: 1600});
    fireEvent.press(view.getByTestId("file-picker-button"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(resizeCalls).toEqual([{width: 1600}]);
    expect(saveCalls).toEqual([{base64: false, compress: 0.8, format: "jpeg"}]);
    // Native reports no size for the re-encoded file, so size is omitted.
    expect(files[0]).toEqual([
      {mimeType: "image/jpeg", name: "IMG_1.jpg", uri: "file:///manipulated.jpg"},
    ]);
    expect(releaseCalls).toHaveBeenCalled();
  });

  it("scales a portrait image to the max height", async () => {
    sourceSize = {height: 4000, width: 3000};
    cameraResult = {assets: [{mimeType: "image/jpeg", uri: "file:///portrait"}], canceled: false};
    const {files, view} = renderPicker({includeCamera: true, maxImageDimension: 1000});
    fireEvent.press(view.getByTestId("file-picker-button"));
    fireEvent.press(view.getByTestId("file-picker-button-camera"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(resizeCalls).toEqual([{height: 1000}]);
    expect(files[0][0].mimeType).toBe("image/jpeg");
    expect(files[0][0].name).toMatch(/^photo-\d+\.jpg$/);
  });

  it("never upscales a smaller image but still re-encodes it", async () => {
    sourceSize = {height: 600, width: 800};
    libraryResult = {
      assets: [{fileName: "small", mimeType: "image/png", uri: "file:///small"}],
      canceled: false,
    };
    const {files, view} = renderPicker({documentTypes: [], maxImageDimension: 1600});
    fireEvent.press(view.getByTestId("file-picker-button"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(resizeCalls).toHaveLength(0);
    expect(saveCalls).toHaveLength(1);
    expect(files[0][0]).toEqual({
      mimeType: "image/jpeg",
      name: "small.jpg",
      uri: "file:///manipulated.jpg",
    });
  });

  it("leaves GIFs and non-images untouched", async () => {
    libraryResult = {
      assets: [{fileName: "funny.gif", fileSize: 10, mimeType: "image/gif", uri: "file:///gif"}],
      canceled: false,
    };
    const {files, view} = renderPicker({documentTypes: [], maxImageDimension: 1600});
    fireEvent.press(view.getByTestId("file-picker-button"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(manipulatedUris).toHaveLength(0);
    expect(files[0]).toEqual([
      {mimeType: "image/gif", name: "funny.gif", size: 10, uri: "file:///gif"},
    ]);
  });

  it("re-encodes images picked as documents", async () => {
    const {files, view} = renderPicker({
      documentTypes: ["image/png"],
      includeImages: false,
      maxImageDimension: 1600,
    });
    fireEvent.press(view.getByTestId("file-picker-button"));
    await waitFor(() => expect(files).toHaveLength(1));
    expect(manipulatedUris).toEqual(["file:///scan.png", "file:///scan.png"]);
    expect(files[0][0]).toMatchObject({mimeType: "image/jpeg", name: "scan.jpg"});
  });

  it("keeps the original file and warns without the uri or name when manipulation fails", async () => {
    renderError = new Error("decode failed");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    libraryResult = {
      assets: [{fileName: "secret.png", mimeType: "image/png", uri: "file:///secret.png"}],
      canceled: false,
    };
    try {
      const {files, view} = renderPicker({documentTypes: [], maxImageDimension: 1600});
      fireEvent.press(view.getByTestId("file-picker-button"));
      await waitFor(() => expect(files).toHaveLength(1));
      expect(files[0]).toEqual([
        {mimeType: "image/png", name: "secret.png", uri: "file:///secret.png"},
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain("secret");
      expect(logged).not.toContain("decode failed");
      expect(logged).toContain("Error");
    } finally {
      warn.mockRestore();
    }
  });

  it("releases the probe when the resize render fails", async () => {
    resizeRenderError = new Error("resize failed at file:///secret.png");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    libraryResult = {
      assets: [{fileName: "secret.png", mimeType: "image/png", uri: "file:///secret.png"}],
      canceled: false,
    };
    try {
      const {files, view} = renderPicker({documentTypes: [], maxImageDimension: 1600});
      fireEvent.press(view.getByTestId("file-picker-button"));
      await waitFor(() => expect(files).toHaveLength(1));
      expect(files[0][0]).toMatchObject({mimeType: "image/png", uri: "file:///secret.png"});
      // The probe context, the probe image and the resize context are all released.
      expect(releaseCalls).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
    } finally {
      resizeRenderError = undefined;
      warn.mockRestore();
    }
  });

  it("returns a data: URL with the decoded size for web images", async () => {
    await withWeb({
      dataUrl: "data:image/png;base64,iVBORw0KGgo=",
      openMenu: false,
      pickedFiles: [{name: "photo.png", size: 5000, type: "image/png"}],
      props: {documentTypes: [], maxImageDimension: 1600},
      run: async ({listeners, rendered: {files, view}}) => {
        fireEvent.press(view.getByTestId("file-picker-button"));
        await listeners.change?.();
        await waitFor(() => expect(files).toHaveLength(1));
        expect(manipulatedUris[0]).toBe("data:image/png;base64,iVBORw0KGgo=");
        expect(saveCalls).toEqual([{base64: true, compress: 0.8, format: "jpeg"}]);
        expect(files[0]).toEqual([
          {
            mimeType: "image/jpeg",
            name: "photo.jpg",
            size: 4,
            uri: "data:image/jpeg;base64,/9j/AA==",
          },
        ]);
      },
    });
  });

  it("keeps the original web file when the re-encoded image has no base64 data", async () => {
    omitBase64 = true;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await withWeb({
        dataUrl: "data:image/png;base64,AAAA",
        openMenu: false,
        pickedFiles: [{name: "photo.png", type: "image/png"}],
        props: {documentTypes: [], maxImageDimension: 1600},
        run: async ({listeners, rendered: {files, view}}) => {
          fireEvent.press(view.getByTestId("file-picker-button"));
          await listeners.change?.();
          await waitFor(() => expect(files).toHaveLength(1));
          expect(files[0]).toEqual([
            {mimeType: "image/png", name: "photo.png", uri: "data:image/png;base64,AAAA"},
          ]);
          expect(warn).toHaveBeenCalledTimes(1);
        },
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("re-encodes images picked through the web document input but not other files", async () => {
    await withWeb({
      dataUrl: "data:image/png;base64,AAAA",
      pickedFiles: [
        {name: "scan.png", type: "image/png"},
        {name: "notes.txt", type: "text/plain"},
      ],
      props: {maxImageDimension: 1600},
      run: async ({listeners, rendered: {files, view}}) => {
        fireEvent.press(view.getByTestId("file-picker-button-document"));
        await listeners.change?.();
        await waitFor(() => expect(files).toHaveLength(1));
        expect(files[0][0]).toMatchObject({mimeType: "image/jpeg", name: "scan.jpg"});
        expect(files[0][0].uri.startsWith("data:image/jpeg;base64,")).toBe(true);
        expect(files[0][1]).toEqual({
          mimeType: "text/plain",
          name: "notes.txt",
          uri: "data:image/png;base64,AAAA",
        });
      },
    });
  });
});
