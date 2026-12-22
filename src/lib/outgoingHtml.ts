/** Convert the editor's local styling to portable HTML for the message body.
 * Work on an inert template, never on the editable DOM or its current selection. */
const FONT = "Calibri, Arial, sans-serif";
const tags = new Set("a b blockquote br caption center code col colgroup del div em font h1 h2 h3 h4 h5 h6 hr i img li ol p pre s small span strike strong sub sup table tbody td tfoot th thead tr u ul".split(" "));
const attributes = new Set("alt title align valign width height colspan rowspan span scope start value dir lang cellpadding cellspacing border bgcolor color".split(" "));
const visual = /^(?:color|background-color|font-weight|font-style|text-decoration(?:-line)?|text-align|vertical-align|white-space|line-height|list-style-type|border(?:-collapse|-(?:top|bottom|left|right))?(?:-(?:width|color|style))?|(?:padding|margin)(?:-(?:left|right|top|bottom))?|width|max-width|min-width|height)$/;

function cleanStyle(target: CSSStyleDeclaration, source: CSSStyleDeclaration) {
  for (const prop of Array.from(source)) {
    const value = source.getPropertyValue(prop);
    if (visual.test(prop) && !/url\(|var\(|expression\(|javascript:|\\|@import/i.test(value)) {
      target.setProperty(prop, value);
    }
  }
}

// Excel copies formatting in .xlNN rules in a <style> outside the table.
// Only inspect simple tag/class rules. Never mount the stylesheet on the page.
function officeStyles(root: DocumentFragment) {
  const styles = new Map<string, CSSStyleDeclaration>();
  for (const style of root.querySelectorAll("style")) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync((style.textContent ?? "").slice(0, 512_000));
      for (const rule of Array.from(sheet.cssRules)) {
        if (!(rule instanceof CSSStyleRule)) continue;
        for (const key of rule.selectorText.split(",").map(s => s.trim())) {
          if (/^(?:[a-z]+)?(?:\.[\w-]+)?$/i.test(key)) styles.set(key, rule.style);
        }
      }
    } catch { /* Unusable clipboard CSS must not discard the cell values. */ }
  }
  return styles;
}

// Word sometimes puts the only visible marker in an Outlook conditional comment.
// Recover its text (never its markup) and keep multi-level or non-decimal numbering.
function wordMarkers(root: DocumentFragment) {
  for (const p of root.querySelectorAll("p, div")) {
    if (!/mso-list\s*:/i.test(p.getAttribute("style") ?? "") && !/MsoListParagraph/i.test(p.className)) continue;
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_COMMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const marker = /^\s*\[if\s+!supportLists\]>([\s\S]*?)<!\[endif\]\s*$/i.exec(node.nodeValue ?? "");
      if (!marker) continue;
      const temp = document.createElement("template");
      temp.innerHTML = marker[1];
      const text = temp.content.textContent?.trim().slice(0, 48);
      if (text) node.parentNode?.insertBefore(document.createTextNode((/^[·\uf0b7]$/.test(text) ? "•" : text) + "\u00a0"), node);
      break;
    }
  }
}

export function outgoingHtml(input: string, clipboard = false): string {
  if (!input) return "";
  const template = document.createElement("template");
  template.innerHTML = input;
  const root = template.content;
  if (clipboard && /supportLists/i.test(input)) wordMarkers(root);
  const rules = officeStyles(root);
  root.querySelectorAll("style,script,meta,base,link,iframe,object,embed,svg,math,template,form,input,button,textarea").forEach(el => el.remove());
  for (const el of Array.from(root.querySelectorAll<HTMLElement>("*"))) {
    const tag = el.localName;
    if (!tags.has(tag) || el.namespaceURI !== "http://www.w3.org/1999/xhtml") {
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    const css = document.createElement("span").style;
    const keys = [tag, ...Array.from(el.classList).flatMap(name => ["." + name, tag + "." + name])];
    for (const key of keys) {
      const style = rules.get(key);
      if (style) cleanStyle(css, style);
    }
    cleanStyle(css, el.style);
    for (const {name,value} of Array.from(el.attributes)) {
      if (attributes.has(name)) continue;
      if (name === "href" && tag === "a" && /^(https?:|mailto:|tel:|#)/i.test(value)) continue;
      if (name === "src" && tag === "img" && /^(?:https?:\/\/|cid:|data:image\/(?:jpeg|png|gif|webp);base64,)/i.test(value)) continue;
      if (!clipboard && name === "class" && (value === "co-signature" || value === "co-mention")) continue;
      if (!clipboard && el.classList.contains("co-mention") && ["data-email", "contenteditable"].includes(name)) continue;
      el.removeAttribute(name);
    }
    if (tag === "img" && !el.getAttribute("src")) { el.remove(); continue; }
    if (tag === "table") {
      css.borderCollapse = "collapse";
      css.maxWidth = "100%";
      el.setAttribute("cellspacing", "0");
      if (!el.hasAttribute("cellpadding")) el.setAttribute("cellpadding","5");
    }
    if (tag === "td" || tag === "th") {
      if (!css.borderTop && !css.borderBottom && !css.borderLeft && !css.borderRight) css.border = "1px solid #b7c3d0";
      if (!css.padding && !css.paddingLeft) css.padding = "5px 8px";
      if (!css.verticalAlign) css.verticalAlign = "top";
      if (tag === "th" && !css.fontWeight) css.fontWeight = "bold";
    }
    if (tag === "p" && !css.margin) css.margin = "0 0 6pt";
    if (tag === "ul" || tag === "ol") {
      css.margin = "4pt 0";
      css.paddingLeft = "22pt";
    }
    if (tag === "blockquote") {
      css.borderLeft = "2px solid #bcc6d3";
      css.margin = "6pt 0";
      css.paddingLeft = "10pt";
    }
    if (!["br","img","hr","col","colgroup","tbody","thead","tfoot","tr"].includes(tag)) {
      css.fontFamily = FONT;
      css.fontSize = "11pt";
      if (css.lineHeight && css.lineHeight !== "normal") css.lineHeight = "1.4";
    }
    if (css.cssText) el.style.cssText = css.cssText;
  }
  return template.innerHTML.replace(/<!--[\s\S]*?-->/g, "");
}
