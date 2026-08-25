import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceFilePreviewPolicyProvider } from "./workspaceFilePreviewPolicy.tsx";
import { WorkspaceFilePreviewSurface } from "./workspaceFilePreviewSurface.tsx";

const activeHtml =
  '<form><input type="file"><script>window.print()</script></form>';

test("HTML preview is inert by default without a host policy", () => {
  const markup = renderPreview();

  assertInertHtmlMarkup(markup);
});

test("HTML preview is inert text when the host disables active HTML", () => {
  const markup = renderToStaticMarkup(
    createElement(
      WorkspaceFilePreviewPolicyProvider,
      { allowActiveHtml: false },
      createPreviewSurface()
    )
  );

  assertInertHtmlMarkup(markup);
});

test("HTML preview stays active when a Local host opts in", () => {
  const markup = renderToStaticMarkup(
    createElement(
      WorkspaceFilePreviewPolicyProvider,
      { allowActiveHtml: true },
      createPreviewSurface()
    )
  );

  assert.match(markup, /<iframe/u);
  assert.match(markup, /sandbox="allow-forms allow-scripts"/u);
});

function assertInertHtmlMarkup(markup: string): void {
  assert.doesNotMatch(markup, /<iframe/u);
  assert.doesNotMatch(markup, /<form/u);
  assert.doesNotMatch(markup, /<input/u);
  assert.doesNotMatch(markup, /<script/u);
  assert.match(markup, /&lt;form&gt;/u);
  assert.match(markup, /window\.print\(\)/u);
}

function renderPreview(): string {
  return renderToStaticMarkup(createPreviewSurface());
}

function createPreviewSurface() {
  return createElement(WorkspaceFilePreviewSurface, {
    directoryMessage: "directory",
    emptyMessage: "empty",
    frameClassName: "frame",
    imageAlt: () => "file",
    loadingIndicator: "loading",
    loadingMessage: "loading",
    renderIcon: () => null,
    state: {
      content: activeHtml,
      entry: { name: "malicious.html" },
      status: "html" as const
    }
  });
}
