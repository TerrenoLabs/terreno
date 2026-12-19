import {describe, expect, it} from "bun:test";
import {renderToStaticMarkup} from "react-dom/server";

import Root from "./+html";

describe("root html", () => {
  it("sets an origin-only referrer policy before any asset node so a token URL never leaks", () => {
    const markup = renderToStaticMarkup(<Root>{null}</Root>);
    // no-referrer or same-origin would send Origin: null on the OAuth link-start form post.
    expect(markup).not.toContain('content="no-referrer"');
    const referrer = markup.indexOf('<meta content="strict-origin" name="referrer"/>');
    expect(referrer).toBeGreaterThan(-1);
    expect(referrer).toBeLessThan(markup.indexOf("</head>"));
  });
});
