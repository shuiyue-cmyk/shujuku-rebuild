export function escapeHtml(value: string): string {
  if (typeof value !== 'string' || !value) return '';
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function stripHtmlTags(html: string): string {
  if (typeof html !== 'string' || !html) return '';
  return html.replace(/<[^>]*>/g, '');
}

const TOAST_HTML_ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'div', 'span', 'p', 'br', 'hr', 'small', 'strong', 'em', 'b', 'i', 'u', 's', 'sub', 'sup', 'code', 'pre', 'blockquote',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col', 'ul', 'ol', 'li',
  'a', 'img', 'button',
]);

/** 连内容一起移除的危险标签（脚本/样式/外链资源/插件嵌入点）。 */
const TOAST_HTML_REMOVE_TAGS: ReadonlySet<string> = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'noscript', 'template',
  'svg', 'math', 'form', 'input', 'select', 'textarea', 'option',
  'audio', 'video', 'source', 'track', 'applet', 'frame', 'frameset', 'dialog', 'portal', 'slot', 'title',
]);

const TOAST_HTML_SAFE_ATTRS: ReadonlySet<string> = new Set([
  'class', 'colspan', 'rowspan', 'width', 'height', 'align', 'valign', 'title',
]);

function filterToastStyle(style: string): string {
  const allowed = /^(?:align-items|justify-content|display|gap|opacity|cursor|color|background-color|font-(?:weight|size|style)|line-height|text-align|white-space|border(?:-collapse|-radius|-color|-style|-width)?|(?:padding|margin)(?:-top|-right|-bottom|-left)?)\s*:\s*[-#.%\w\s]+$/i;
  const declarations = style.split(';');
  const safe = declarations.filter((declaration) => !declaration.trim() || allowed.test(declaration.trim()));
  return safe.join(';').trim();
}

/**
 * URL 白名单：http(s) 绝对地址；img 额外放行非 SVG 位图 data:image/*。
 * 剥掉所有控制符与空白后再判定，防 java\tscript: 之类混淆绕过。
 */
function isSafeToastUrl(value: string, allowDataImage: boolean): boolean {
  const normalized = String(value ?? '')
    .replace(/[\u0000-\u0020]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  if (/^https?:/.test(normalized)) return true;
  if (allowDataImage && /^data:image\/(png|jpe?g|gif|webp|bmp|avif);/.test(normalized)) return true;
  return false;
}

/**
 * 按白名单净化富文本 toast 标记：危险标签连内容移除、未知标签解包保留文本、
 * 保留插件按钮所需的标识和排版。非浏览器环境返回空串。
 */
export function sanitizeToastHtml(raw: string): string {
  if (typeof DOMParser === 'undefined') return '';
  try {
    const doc = new DOMParser().parseFromString(String(raw ?? ''), 'text/html');
    const sanitizeElement = (el: Element): void => {
      const tag = el.tagName.toLowerCase();
      if (TOAST_HTML_REMOVE_TAGS.has(tag)) {
        el.remove();
        return;
      }
      if (!TOAST_HTML_ALLOWED_TAGS.has(tag)) {
        // 未知标签：先净化子树再解包，保留其中的文本与合法标记。
        Array.from(el.children).forEach((child) => sanitizeElement(child));
        const parent = el.parentNode;
        if (parent) {
          while (el.firstChild) parent.insertBefore(el.firstChild, el);
          el.remove();
        }
        return;
      }
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
          continue;
        }
        if (name === 'id' || name === 'type') {
          const allowed = tag === 'button' && (name === 'id'
            ? /^(?:acu|qrf)-[a-z0-9_-]+$/i.test(attr.value)
            : attr.value === 'button');
          if (!allowed) el.removeAttribute(attr.name);
          continue;
        }
        if (name === 'style') {
          const safe = filterToastStyle(attr.value);
          if (safe) el.setAttribute(name, safe);
          else el.removeAttribute(name);
          continue;
        }
        if (name === 'href') {
          if (tag !== 'a' || !isSafeToastUrl(attr.value, false)) el.removeAttribute(attr.name);
          continue;
        }
        if (name === 'src') {
          if (tag !== 'img' || !isSafeToastUrl(attr.value, true)) el.removeAttribute(attr.name);
          continue;
        }
        if (!TOAST_HTML_SAFE_ATTRS.has(name)) {
          el.removeAttribute(attr.name);
        }
      }
      Array.from(el.children).forEach((child) => sanitizeElement(child));
    };
    Array.from(doc.body.children).forEach((child) => sanitizeElement(child));
    return doc.body.innerHTML;
  } catch {
    return '';
  }
}
