import type {Page} from "@playwright/test";

interface PickedFile {
  buffer: Buffer;
  mimeType: string;
  name: string;
}

/**
 * Opens a `FilePickerButton` menu, chooses one source, and answers the browser file dialog.
 * The picker creates its file input on click, so the chooser is awaited, never the input.
 */
export const pickWithFilePicker = async ({
  file,
  page,
  source,
  triggerTestID,
}: {
  file: PickedFile;
  page: Page;
  source: "camera" | "document" | "photo";
  triggerTestID: string;
}): Promise<void> => {
  await page.getByTestId(triggerTestID).click();
  const item = page.getByTestId(`${triggerTestID}-${source}`);
  await item.waitFor({state: "visible"});
  const chooserPromise = page.waitForEvent("filechooser");
  await item.click();
  const chooser = await chooserPromise;
  await chooser.setFiles(file);
};
