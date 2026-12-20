const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { marked } = require('marked');
const katex = require('katex');

marked.setOptions({ gfm: true, breaks: false });

// ---- LaTeX math extensions for marked (ported from preload.js) ----

// Inline math: \( ... \)
const inlineMathExtension = {
  name: 'inlineMath',
  level: 'inline',
  start(src) {
    return src.indexOf('\\(');
  },
  tokenizer(src) {
    const match = src.match(/^\\\(([\s\S]*?)\\\)/);
    if (match) {
      return {
        type: 'inlineMath',
        raw: match[0],
        text: match[1].trim()
      };
    }
  },
  renderer(token) {
    try {
      return katex.renderToString(token.text, {
        throwOnError: false,
        displayMode: false
      });
    } catch (e) {
      return `<code>${token.text}</code>`;
    }
  }
};

// Display/block math: \[ ... \]
const blockMathExtension = {
  name: 'blockMath',
  level: 'block',
  start(src) {
    return src.indexOf('\\[');
  },
  tokenizer(src) {
    const match = src.match(/^\\\[([\s\S]*?)\\\]/);
    if (match) {
      return {
        type: 'blockMath',
        raw: match[0],
        text: match[1].trim()
      };
    }
  },
  renderer(token) {
    try {
      return katex.renderToString(token.text, {
        throwOnError: false,
        displayMode: true
      });
    } catch (e) {
      return `<pre><code>${token.text}</code></pre>`;
    }
  }
};

marked.use({ extensions: [inlineMathExtension, blockMathExtension] });

// Add anchor ids to headings so the in-page TOC can jump to them.
let slugCounts = {};
function slugify(text) {
  const base = text.replace(/<[^>]*>/g, '').trim().toLowerCase()
    .replace(/[^\w一-鿿-]+/g, '-').replace(/^-+|-+$/g, '') || 'section';
  const n = (slugCounts[base] || 0) + 1;
  slugCounts[base] = n;
  return n > 1 ? `${base}-${n}` : base;
}

marked.use({
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      return `<h${depth} id="${slugify(html)}">${html}</h${depth}>\n`;
    }
  }
});

// Decode single-line JSON blocks embedded by CodeBuddy chat exports, e.g.
// {"type":"reasoning","text":"...\n..."} — their newlines are literal escape
// sequences and would render as one long string. Convert them to blockquotes.
// Lines inside fenced code blocks are left untouched.
function decodeEmbeddedJson(text) {
  let inFence = false;
  return text.split('\n').map((line) => {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      return line;
    }
    if (inFence || !trimmed.startsWith('{"type"')) return line;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch (e) {
      return line;
    }
    if (typeof obj.text !== 'string') return line;
    const label = obj.type === 'reasoning' ? '思考过程' : obj.type;
    const body = obj.text.replace(/\r\n/g, '\n');
    const quoted = body.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
    return `> **${label}**\n>\n${quoted}`;
  }).join('\n');
}

function renderMarkdown(text) {
  try {
    slugCounts = {};
    return marked.parse(decodeEmbeddedJson(text || ''));
  } catch (e) {
    return `<p>渲染失败：${e.message}</p>`;
  }
}

// Rewrite relative <img> sources so the webview can load them:
// - files under a resource root (document dir or a workspace folder) become
//   webview URIs;
// - files outside every root (e.g. `../img.png` in a single-file window) are
//   embedded as base64 data URIs, which the CSP's `img-src data:` allows.
// marked may already have URL-encoded the src (e.g. `<pic one.png>` becomes
// `pic%20one.png`), so decode first and fall back to the raw form on disk.
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif',
};
const MAX_EMBED_BYTES = 20 * 1024 * 1024; // don't inline absurdly large files

function isUnder(p, root) {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function fixImageSources(html, webview, docDir, roots) {
  return html.replace(/(<img\b[^>]*?\bsrc=")([^"]*)(")/gi, (match, pre, src, post) => {
    if (/^(https?|data|blob):/i.test(src)) return match;
    let rel = src;
    try { rel = decodeURIComponent(src); } catch (e) { /* keep raw src */ }
    let abs = path.resolve(docDir, rel);
    if (!fs.existsSync(abs)) {
      const raw = path.resolve(docDir, src);
      if (fs.existsSync(raw)) abs = raw;
    }
    if (fs.existsSync(abs) && !roots.some(root => isUnder(abs, root))) {
      // Outside every resource root: inline the file as a data URI
      const mime = IMAGE_MIME[path.extname(abs).toLowerCase()];
      try {
        if (mime && fs.statSync(abs).size <= MAX_EMBED_BYTES) {
          const b64 = fs.readFileSync(abs).toString('base64');
          return pre + `data:${mime};base64,${b64}` + post;
        }
      } catch (e) { /* fall through to webview URI */ }
    }
    return pre + webview.asWebviewUri(vscode.Uri.file(abs)).toString() + post;
  });
}

function getNonce() {
  let text = '';
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}

function getHtml(webview, mediaRoot, bodyHtml, title) {
  const nonce = getNonce();
  const katexCss = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'katex', 'katex.min.css'));
  const readerCss = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'reader.css'));
  const readerJs = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'reader.js'));
  const csp = [
    `default-src 'none'`,
    `img-src ${webview.cspSource} https: data:`,
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `font-src ${webview.cspSource}`,
    `script-src 'nonce-${nonce}'`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${katexCss}">
<link rel="stylesheet" href="${readerCss}">
<title>${title}</title>
</head>
<body>
  <div id="content">
    <div class="page">${bodyHtml}</div>
  </div>
  <script nonce="${nonce}" src="${readerJs}"></script>
</body>
</html>`;
}

class MdReaderEditorProvider {
  constructor(context) {
    this.context = context;
  }

  static register(context) {
    return vscode.window.registerCustomEditorProvider(
      MdReaderEditorProvider.viewType,
      new MdReaderEditorProvider(context),
      { webviewOptions: { retainContextWhenHidden: true } }
    );
  }

  async openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document, webviewPanel) {
    const mediaRoot = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const docDir = vscode.Uri.joinPath(document.uri, '..');
    const workspaceRoots = (vscode.workspace.workspaceFolders || [])
      .map(f => f.uri);
    webviewPanel.webview.options = {
      enableScripts: true,
      // media/: CSS/JS/fonts; docDir + workspace folders: document images
      localResourceRoots: [mediaRoot, docDir, ...workspaceRoots],
    };
    const resourceRoots = [docDir, ...workspaceRoots].map(u => u.fsPath);

    const fileName = document.uri.path.split('/').pop() || 'Markdown';

    const update = async () => {
      let text = '';
      try {
        const doc = await vscode.workspace.openTextDocument(document.uri);
        text = doc.getText();
      } catch (e) {
        const raw = await vscode.workspace.fs.readFile(document.uri);
        text = Buffer.from(raw).toString('utf-8');
      }
      webviewPanel.webview.html = getHtml(
        webviewPanel.webview,
        mediaRoot,
        fixImageSources(renderMarkdown(text), webviewPanel.webview, docDir.fsPath, resourceRoots),
        fileName
      );
    };

    const changeSub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.toString() === document.uri.toString()) {
        update();
      }
    });
    webviewPanel.onDidDispose(() => changeSub.dispose());

    webviewPanel.webview.onDidReceiveMessage((msg) => {
      if (msg && msg.type === 'openExternal' && typeof msg.url === 'string') {
        if (/^https?:\/\//i.test(msg.url)) {
          vscode.env.openExternal(vscode.Uri.parse(msg.url));
        }
      } else if (msg && msg.type === 'refresh') {
        update();
      }
    });

    await update();
  }
}

MdReaderEditorProvider.viewType = 'mdReader.preview';

function activate(context) {
  context.subscriptions.push(MdReaderEditorProvider.register(context));
}

function deactivate() {}

module.exports = { activate, deactivate };
