import DOMPurify from "dompurify";
import { marked } from "marked";
import { useMemo } from "react";

marked.setOptions({ gfm: true, breaks: true });

// Links in agent-written content open in a new tab and never leak the referrer.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.getAttribute("href")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer nofollow");
  }
  // Articles and notes can carry text from tickets: loading its pictures would tell another site who is reading.
  if (node.tagName === "IMG" && !/^data:image\//i.test(node.getAttribute("src") ?? "")) {
    node.removeAttribute("src");
    node.setAttribute("alt", `[Image not shown${node.getAttribute("alt") ? `: ${node.getAttribute("alt")}` : ""}]`);
  }
});

export function renderMarkdown(source: string): string {
  const html = marked.parse(source ?? "", { async: false });
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "input", "button", "picture", "source", "video", "audio", "track"],
    // These can also load something from another site.
    FORBID_ATTR: ["style", "srcset", "background", "poster"],
  });
}

export function Markdown({ source, className }: { source: string; className?: string }) {
  const html = useMemo(() => renderMarkdown(source), [source]);
  return <div className={`md ${className ?? ""}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
