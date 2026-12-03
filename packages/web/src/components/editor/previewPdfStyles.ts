/** Markdown 导出 PDF 用的白底矢量打印样式表（含 highlight.js 与 KaTeX 规则）。 */
export const MARKDOWN_PRINT_CSS = `
@page {
  margin: 16mm 14mm;
}
* {
  box-sizing: border-box;
}
html,
body {
  margin: 0;
  padding: 0;
  background: #fff;
  color: #1f1f24;
  font:
    13.5px/1.65 -apple-system,
    BlinkMacSystemFont,
    'Segoe UI',
    'PingFang SC',
    'Hiragino Sans GB',
    'Microsoft YaHei',
    sans-serif;
  -webkit-font-smoothing: antialiased;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.md {
  max-width: 100%;
  overflow-wrap: break-word;
}
.md > :first-child {
  margin-top: 0;
}
.md > :last-child {
  margin-bottom: 0;
}
.md h1,
.md h2,
.md h3,
.md h4,
.md h5,
.md h6 {
  color: #111116;
  font-weight: 600;
  line-height: 1.35;
  break-after: avoid;
  page-break-after: avoid;
}
.md h1 {
  font-size: 22px;
  margin: 0 0 12px;
  padding-bottom: 6px;
  border-bottom: 1px solid #e2e2e6;
}
.md h2 {
  font-size: 17.5px;
  margin: 20px 0 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid #ececef;
}
.md h3 {
  font-size: 15px;
  margin: 16px 0 6px;
}
.md h4,
.md h5,
.md h6 {
  font-size: 13.5px;
  margin: 12px 0 4px;
}
.md p,
.md ul,
.md ol,
.md blockquote,
.md pre,
.md table {
  margin: 0 0 10px;
}
.md ul,
.md ol {
  padding-left: 22px;
}
.md li + li {
  margin-top: 3px;
}
.md hr {
  border: 0;
  border-top: 1px solid #e2e2e6;
  margin: 16px 0;
}
.md a {
  color: #2563eb;
  text-decoration: underline;
  overflow-wrap: anywhere;
}
.md blockquote {
  border-left: 3px solid #d0d0d8;
  padding: 2px 0 2px 12px;
  color: #52525b;
  break-inside: avoid;
  page-break-inside: avoid;
}
.md code {
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 12px;
  background: #f3f4f6;
  color: #1f1f24;
  border-radius: 4px;
  padding: 1px 4px;
}
.md .ccode {
  border: 1px solid #e2e2e6;
  border-radius: 6px;
  margin: 0 0 10px;
  background: #f8f9fb;
  overflow: visible;
}
.md .ccode-h {
  display: flex;
  align-items: center;
  height: 24px;
  padding: 0 10px;
  background: #f0f1f4;
  border-bottom: 1px solid #e2e2e6;
  border-radius: 5px 5px 0 0;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 11px;
  color: #5e5e66;
  break-after: avoid;
  page-break-after: avoid;
}
.md .ccode-copy {
  display: none !important;
}
.md pre,
.md .ccode pre {
  margin: 0;
  padding: 10px 12px;
  background: #f8f9fb;
  color: #1f1f24;
  max-height: none;
  overflow: visible;
  border: 0;
  border-radius: 0 0 5px 5px;
}
.md > pre {
  margin: 0 0 10px;
  border: 1px solid #e2e2e6;
  border-radius: 6px;
}
.md pre code,
.md .ccode pre code {
  display: block;
  background: none;
  padding: 0;
  color: inherit;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.55;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.hljs-keyword,
.hljs-selector-tag,
.hljs-literal,
.hljs-section,
.hljs-doctag,
.hljs-name {
  color: #8a3ab9;
}
.hljs-string,
.hljs-regexp,
.hljs-symbol,
.hljs-bullet,
.hljs-addition,
.hljs-template-variable,
.hljs-attribute {
  color: #1f7a47;
}
.hljs-comment,
.hljs-quote {
  color: #6c6c74;
  font-style: italic;
}
.hljs-title,
.hljs-title.function_,
.hljs-function .hljs-title,
.hljs-selector-id,
.hljs-selector-class {
  color: #2f4f9a;
}
.hljs-number,
.hljs-built_in,
.hljs-params {
  color: #9a6412;
}
.hljs-type,
.hljs-title.class_,
.hljs-class .hljs-title,
.hljs-variable.language_ {
  color: #8a5a12;
}
.hljs-attr,
.hljs-variable,
.hljs-property,
.hljs-operator,
.hljs-punctuation {
  color: #2f4f9a;
}
.hljs-meta,
.hljs-meta .hljs-keyword {
  color: #6c6c74;
}
.hljs-tag,
.hljs-deletion {
  color: #b3362c;
}
.md-table {
  overflow: visible;
  max-width: 100%;
  margin: 0 0 10px;
}
.md table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  margin: 0;
}
.md thead {
  display: table-header-group;
}
.md tr {
  break-inside: avoid;
  page-break-inside: avoid;
}
.md th,
.md td {
  border: 1px solid #d6d6dc;
  padding: 6px 8px;
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}
.md th {
  background: #f3f4f6;
  font-weight: 600;
}
.md input[type='checkbox'] {
  margin-right: 6px;
  vertical-align: middle;
}
.md img,
.md .md-img {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 10px 0;
  border-radius: 6px;
  border: 1px solid #e2e2e6;
  break-inside: avoid;
  page-break-inside: avoid;
}
.md .md-img-state {
  display: inline-block;
  margin: 6px 0;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px dashed #d6d6dc;
  color: #6c6c74;
  font-size: 12px;
}
.md .katex {
  font-size: 1.08em;
}
.md .katex-display {
  margin: 10px 0;
  overflow: visible;
  break-inside: avoid;
  page-break-inside: avoid;
}
.md .cmermaid {
  background: #fff;
  break-inside: avoid;
  page-break-inside: avoid;
}
.md .cmermaid-actions {
  display: none !important;
}
.md .cmermaid-body {
  background: #fff;
  max-height: none;
  overflow: visible;
}
.md .cmermaid-canvas {
  display: flex;
  justify-content: center;
  padding: 12px 10px;
}
.md .cmermaid-canvas svg {
  display: block;
  max-width: 100%;
  height: auto;
}
.md .ccarousel {
  background: #fff;
}
.md .ccarousel-actions,
.md .ccarousel-foot,
.md .ccarousel-count {
  display: none !important;
}
.md .ccarousel-slide {
  display: block !important;
  break-inside: avoid;
  page-break-inside: avoid;
}
.md .ccarousel-slide + .ccarousel-slide {
  border-top: 1px solid #e2e2e6;
}
.md .ccarousel-slide[data-slide-label]::before {
  content: attr(data-slide-label);
  display: block;
  padding: 6px 12px 0;
  font-family: ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: #6c6c74;
}
.md .ccarousel-slide-content {
  padding: 10px 12px;
  max-height: none;
  overflow: visible;
  background: #fff;
}
.md .ccarousel-slide.image-only .ccarousel-slide-content {
  display: flex;
  flex-direction: column;
  align-items: center;
}
.md .ccarousel-slide.image-only .ccarousel-slide-content .md-img {
  margin: 0 auto;
  max-height: 460px;
  width: auto;
  max-width: 100%;
  object-fit: contain;
}
.md .ccarousel-caption {
  padding: 4px 12px 10px;
  color: #5e5e66;
  font-size: 11.5px;
  line-height: 1.45;
  text-align: center;
}
`
