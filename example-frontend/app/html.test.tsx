import {describe, expect, it} from "bun:test";
import {renderToStaticMarkup} from "react-dom/server";

import Root from "./+html";

describe("root html", () => {
  it("sets a no-referrer policy before any asset node so a token URL never leaks", () => {
    const markup = renderToStaticMarkup(<Root>{null}</Root>);
    const referrer = markup.indexOf('<meta content="no-referrer" name="referrer"/>');
    expect(referrer).toBeGreaterThan(-1);
    expect(referrer).toBeLessThan(markup.indexOf("</head>"));
  });
});
