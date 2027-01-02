import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../src/components/Markdown";

const render = (source: string) => {
  const node = document.createElement("div");
  node.innerHTML = renderMarkdown(source);
  return node;
};

describe("text from tickets", () => {
  it.each([
    "![Chart](https://other.example/a.png)",
    '<img src="//other.example/a.png" srcset="https://other.example/b.png 2x" alt="Chart">',
    '<img src="/api/orgs" alt="Chart">',
    '<p style="background:url(https://other.example/a.png)">Chart</p>',
    '<video poster="https://other.example/a.png" src="https://other.example/v.mp4">Chart</video>',
    '<table background="https://other.example/a.png"><tr><td>Chart</td></tr></table>',
  ])("loads nothing: %s", (source) => {
    const node = render(source);
    expect(node.innerHTML).not.toMatch(/other\.example|\/api\//);
  });

  it("copes with nothing to show", () => expect(renderMarkdown("")).toBe(""));

  it("says where a picture was, and keeps embedded ones and links", () => {
    const replaced = render("![Chart <b>](https://other.example/a.png)");
    expect(replaced.textContent!.trim()).toBe("[Image not shown: Chart <b>]");
    expect(replaced.querySelector("img, b")).toBeNull();
    expect(render("![Dot](data:image/gif;base64,R0lGODlhAQABAAAAACw=)").querySelector("img")!.src).toMatch(/^data:image/);
    expect(render("[Guide](https://other.example/guide)").querySelector("a")!.rel).toContain("noreferrer");
  });
});
