import {PDFiumLibrary} from "@hyzyla/pdfium";

export interface RasterPage {
  /** RGBA pixels, row by row. */
  data: Buffer;
  height: number;
  width: number;
}

/**
 * Rasterizes every page of a PDF on its displayed (rotated, cropped) box at one pixel per PDF
 * point, the scale review pages are frozen at, so spot geometry maps to the same pixels.
 */
export const rasterizePdf = async (bytes: Buffer): Promise<RasterPage[]> => {
  const library = await PDFiumLibrary.init();
  try {
    const document = await library.loadDocument(bytes);
    try {
      const pages: RasterPage[] = [];
      for (let index = 0; index < document.getPageCount(); index += 1) {
        const rendered = await document.getPage(index).render({render: "bitmap", scale: 1});
        pages.push({
          data: Buffer.from(rendered.data),
          height: rendered.height,
          width: rendered.width,
        });
      }
      return pages;
    } finally {
      document.destroy();
    }
  } finally {
    library.destroy();
  }
};
