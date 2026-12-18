import {describe, expect, it} from "bun:test";
import {strToU8, zipSync} from "fflate";
import {documentText, previewKind, readPreview} from "./filePreview";

const file = {mimeType: "application/octet-stream", name: "Notes.DOCX", uri: "file:///notes.docx"};
describe("local file previews", () => {
  it("reads the Word body without executing markup or including unrelated entries", async () => {
    const bytes = zipSync({
      "word/document.xml": strToU8(
        "<w:document><w:p><w:t>One &amp; two</w:t></w:p><w:p><w:t>Three&#33;</w:t><w:br/><w:t>東京</w:t></w:p></w:document>"
      ),
      "word/header.xml": strToU8("Header"),
    });
    expect(
      await readPreview({...file, uri: `data:;base64,${Buffer.from(bytes).toString("base64")}`})
    ).toBe("One & two\nThree!\n東京");
  });
  it("keeps visible runs and skips field instructions, deleted text and arbitrary tags", () => {
    const xml =
      '<w:p><w:instrText>LINK</w:instrText><w:delText>hidden</w:delText><w:t xml:space="preserve">A &lt; B</w:t><w:tab/><script>ignored</script><w:t>C</w:t></w:p>';
    expect(documentText(zipSync({"word/document.xml": strToU8(xml)}))).toBe("A < B\tC");
  });
  it("rejects invalid archives and remote paths", async () => {
    expect(() => documentText(zipSync({}))).toThrow();
    await expect(readPreview({...file, uri: "https://example.com/private"})).rejects.toThrow();
  });
  it("reads plain text and handles missing MIME types", async () => {
    expect(await readPreview({...file, name: "notes.csv", uri: "data:text/csv;base64,YSxi"})).toBe(
      "a,b"
    );
    for (const [name, kind] of [
      ["a.jpg", "image"],
      ["a.PDF", "pdf"],
      ["a.docx", "docx"],
      ["a.json", "text"],
      ["a.zip", "unsupported"],
    ]) {
      expect(previewKind({...file, name})).toBe(kind);
    }
  });
});
