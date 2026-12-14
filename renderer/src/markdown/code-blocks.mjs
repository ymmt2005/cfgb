import { pluginLineNumbers } from "@expressive-code/plugin-line-numbers";

// Expressive Code's options for code blocks, the same in the build and the
// editor's preview. A call returns new objects, which Expressive Code may
// change.
export function codeBlockOptions() {
  return {
    plugins: [pluginLineNumbers()],
    defaultProps: { showLineNumbers: true },
    themes: ["github-light", "github-dark"],
    themeCssSelector: (theme) =>
      theme.type === "dark" ? '[data-theme="dark"]' : '[data-theme="light"]',
    useStyleReset: false,
    // Use the same spacing and palette tokens as the site styles.
    styleOverrides: {
      borderRadius: "0.45rem",
      borderWidth: "1px",
      borderColor: "var(--line)",
      gutterForeground: "var(--faint)",
      gutterBorderWidth: "0px",
      codeBackground: "var(--code-bg)",
      codeFontFamily: "var(--mono)",
      codeFontSize: "0.86rem",
      codeLineHeight: "1.55",
      codePaddingBlock: "0.75rem",
      codePaddingInline: "0.9rem",
      uiFontFamily: "var(--mono)",
      uiFontSize: "0.78rem",
      frames: {
        frameBoxShadowCssValue: "var(--shadow)",
        editorActiveTabBackground: "var(--code-bg)",
        editorActiveTabForeground: "var(--muted)",
        editorTabBarBackground: "var(--code-bg)",
        editorTabBarBorderBottomColor: "var(--line)",
        editorActiveTabIndicatorTopColor: "transparent",
        editorActiveTabIndicatorBottomColor: "transparent",
      },
      textMarkers: {
        markBackground: "var(--mark)",
        markBorderColor: "transparent",
      },
    },
  };
}
