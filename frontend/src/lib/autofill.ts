// 全局关闭输入框自动填充与浏览器密码保存。
// 表单级 autocomplete="off" 会被部分浏览器忽略；这里在 React 挂载前统一给所有
// <input> / <textarea> / <form> 打上 off，并监听后续动态插入的节点，涉及组件无需逐个加属性。
// 例外：端口访问登录页的密码输入框保留 type="password"（密文），其余密码类输入一律明文。
const NO_AUTOFILL_TAGS = new Set(["INPUT", "TEXTAREA", "FORM"]);

function disableAutofill(root: ParentNode): void {
  for (const el of root.querySelectorAll("input, textarea, form")) {
    if (NO_AUTOFILL_TAGS.has(el.tagName)) el.setAttribute("autocomplete", "off");
  }
}

/** 返回安装后的清理函数，便于单测。 */
export function installAutofillGuard(doc: Document = document): () => void {
  disableAutofill(doc);
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element) {
          disableAutofill(node);
          if (NO_AUTOFILL_TAGS.has(node.tagName)) node.setAttribute("autocomplete", "off");
        }
      }
    }
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  return () => observer.disconnect();
}

installAutofillGuard();
