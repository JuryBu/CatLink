import katex from "katex";
import "katex/dist/katex.min.css";

export function renderLatexToHtml(expr: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: false,
      trust: false,
      maxSize: 10,
      maxExpand: 200,
      output: "htmlAndMathml",
    });
  } catch {
    return null;
  }
}
