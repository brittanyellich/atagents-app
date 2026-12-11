// A small, safe Markdown subset for chat messages. Everything is escaped
// first, so raw HTML in a message is shown as text. Links must be http(s)
// and open without a referrer; image syntax becomes a plain link, so a
// message can never make the browser fetch a remote image.

const ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
export const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);

function safeUrl(raw) {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

const link = (href, label) =>
  `<a href="${escapeHtml(href)}" rel="noopener noreferrer nofollow" target="_blank">${label}</a>`;

// Inline spans on already-split plain text (code spans are handled first so
// their contents stay literal).
function inline(text) {
  const parts = text.split(/(`[^`\n]+`)/);
  return parts
    .map((part, i) => {
      if (i % 2) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      const tokens = [];
      const keep = (html) => `\u0000${tokens.push(html) - 1}\u0000`;
      let out = part.replace(
        /!?\[([^\]\n]{1,500})\]\(([^)\s]{1,2000})\)/g,
        (whole, label, href) => {
          const url = safeUrl(href);
          return url ? keep(link(url, escapeHtml(label))) : whole;
        },
      );
      out = out.replace(/\bhttps?:\/\/[^\s<>()\u0000]{1,2000}/g, (raw) => {
        const trimmed = raw.replace(/[.,;:!?'"]+$/, "");
        const url = safeUrl(trimmed);
        return url
          ? keep(link(url, escapeHtml(trimmed))) + raw.slice(trimmed.length)
          : raw;
      });
      out = escapeHtml(out)
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
        .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>")
        .replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
      return out.replace(/\u0000(\d+)\u0000/g, (_m, n) => tokens[n]);
    })
    .join("");
}

export function renderMarkdown(source) {
  const blocks = String(source).replace(/\r\n?/g, "\n").split(/```/);
  return blocks
    .map((block, i) => {
      if (i % 2 && i < blocks.length - 1)
        return `<pre><code>${escapeHtml(block.replace(/^[\w-]*\n/, ""))}</code></pre>`;
      if (i % 2) block = "```" + block;
      return block
        .split(/\n{2,}/)
        .filter((para) => para.trim())
        .map((para) => {
          // Group runs of list or quote lines; other lines join with <br>.
          const out = [];
          let run;
          for (const line of para.split("\n")) {
            const kind = /^\s*[-*] /.test(line)
              ? "ul"
              : /^> ?/.test(line)
                ? "blockquote"
                : "p";
            if (run?.kind !== kind) out.push((run = { kind, lines: [] }));
            run.lines.push(line);
          }
          return out
            .map(({ kind, lines }) =>
              kind === "ul"
                ? `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-*] /, ""))}</li>`).join("")}</ul>`
                : kind === "blockquote"
                  ? `<blockquote>${lines.map((l) => inline(l.replace(/^> ?/, ""))).join("<br>")}</blockquote>`
                  : `<p>${lines.map(inline).join("<br>")}</p>`,
            )
            .join("");
        })
        .join("");
    })
    .join("");
}
