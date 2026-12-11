import assert from "node:assert/strict";
import { test } from "node:test";
import { renderMarkdown } from "../public/markdown.js";

test("raw HTML is shown as text", () => {
  const html = renderMarkdown(
    '<img src=x onerror="alert(1)"><script>alert(1)</script>',
  );
  assert.doesNotMatch(html, /<img|<script/);
  assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
});

test("images never load; image syntax is a plain link", () => {
  const html = renderMarkdown("![cat](https://evil.test/track.png)");
  assert.doesNotMatch(html, /<img/);
  assert.match(
    html,
    /<a href="https:\/\/evil\.test\/track\.png" rel="noopener noreferrer nofollow"/,
  );
});

test("only http(s) links become links", () => {
  for (const bad of [
    "[x](javascript:alert(1))",
    "[x](data:text/html,hi)",
    '[x](https://a.test/"onmouseover="alert(1))',
  ])
    assert.doesNotMatch(
      renderMarkdown(bad),
      /href="(javascript|data)|" onmouseover/,
    );
  assert.match(
    renderMarkdown("see https://example.com/a?b=1&c=2."),
    /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2" [^>]*>https:\/\/example\.com\/a\?b=1&amp;c=2<\/a>\./,
  );
});

test("basic formatting renders", () => {
  assert.equal(
    renderMarkdown("**bold** *em* `<b>` ~~old~~"),
    "<p><strong>bold</strong> <em>em</em> <code>&lt;b&gt;</code> <del>old</del></p>",
  );
  assert.equal(
    renderMarkdown("```js\nconst a = '<x>';\n```"),
    "<pre><code>const a = &#39;&lt;x&gt;&#39;;\n</code></pre>",
  );
  assert.equal(renderMarkdown("- a\n- b"), "<ul><li>a</li><li>b</li></ul>");
  assert.equal(
    renderMarkdown("Plan:\n- a\n- b"),
    "<p>Plan:</p><ul><li>a</li><li>b</li></ul>",
  );
  assert.equal(
    renderMarkdown("line1\nline2\n\npara"),
    "<p>line1<br>line2</p><p>para</p>",
  );
});
