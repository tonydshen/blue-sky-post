/**
 * Rich text editor for Blue Sky Post articles.
 *
 * A WebView hosts a contentEditable area; the formatting toolbar is native.
 * Commands use document.execCommand, which every Android/iOS WebView still
 * supports. Output is plain, portable HTML (p, h3, b, i, u, ul/ol/li, br,
 * text-align styles) that the server sanitizes again before publishing.
 */
import React, { useMemo, useRef, useState } from "react";
import {
  Alert,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";
import { WebView as RNWebView, WebViewMessageEvent, WebViewProps } from "react-native-webview";

// react-native-webview 14 types the component as `WebView<P = undefined>`,
// and `WebViewProps & undefined` collapses to `never` under TypeScript 6.
// Re-type it with just the props and ref methods used here.
type WebViewHandle = { injectJavaScript: (script: string) => void };
const WebView = RNWebView as unknown as React.ComponentType<
  WebViewProps & { ref?: React.Ref<WebViewHandle> }
>;

type Align = "left" | "center" | "right";

interface FormatState {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  heading: boolean;
  ul: boolean;
  ol: boolean;
  align: Align;
  link: { href: string; text: string } | null; // link under the cursor
  selText: string; // currently selected text
}

const EMPTY_STATE: FormatState = {
  bold: false,
  italic: false,
  underline: false,
  heading: false,
  ul: false,
  ol: false,
  align: "left",
  link: null,
  selText: "",
};

const looksLikeUrl = (s: string) => /^(https?:\/\/|www\.)\S+$/i.test(s.trim());

// Accept "example.com", "www.x.com", "name@mail.com", full URLs; return a
// safe href or null. Only web, email and phone links are allowed.
export const normalizeLinkUrl = (raw: string): string | null => {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return null;
  if (/^(https?:\/\/|mailto:|tel:)/i.test(s)) return s;
  if (/^[^@/]+@[^@/]+\.[^@/]+$/.test(s)) return `mailto:${s}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^:]+:\d/.test(s)) return null; // other schemes (javascript:, ...)
  if (/^[^./]+\.[^.]/.test(s) || /^www\./i.test(s)) return `https://${s}`;
  return null;
};

interface Props {
  /** HTML to start with. Only read on mount; key the component per article. */
  initialHtml: string;
  placeholder?: string;
  onChange: (html: string, text: string) => void;
}

// Safely embed a string in an inline <script> (no "</script>" breakout).
const toScriptLiteral = (s: string) =>
  JSON.stringify(s).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

const buildEditorHtml = (initialHtml: string, placeholder: string) => `<!DOCTYPE html>
<html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
<style>
  html, body { margin: 0; padding: 0; height: 100%; background: #fff; }
  body { font-family: -apple-system, Roboto, "Helvetica Neue", sans-serif;
         font-size: 17px; line-height: 1.55; color: #222; -webkit-text-size-adjust: 100%; }
  #editor { min-height: 100%; padding: 12px 14px 80px; outline: none; box-sizing: border-box;
            word-wrap: break-word; }
  #editor.empty::before { content: attr(data-placeholder); color: #aaa; position: absolute;
                          pointer-events: none; }
  p, div { margin: 0 0 0.7em; }
  h3 { font-size: 1.25em; margin: 0.4em 0 0.5em; }
  ul, ol { margin: 0 0 0.7em; padding-left: 1.5em; }
  a { color: #007bff; text-decoration: underline; }
</style>
</head><body>
<div id="editor" contenteditable="true"></div>
<script>
(function () {
  var ed = document.getElementById('editor');
  ed.setAttribute('data-placeholder', ${toScriptLiteral(placeholder)});
  document.execCommand('defaultParagraphSeparator', false, 'p');
  ed.innerHTML = ${toScriptLiteral(initialHtml)} || '<p><br></p>';

  function post(msg) { window.ReactNativeWebView.postMessage(JSON.stringify(msg)); }
  function isEmpty() { return ed.innerText.trim() === '' && !ed.querySelector('li'); }

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // The <a> element containing the cursor, if any
  function currentLink() {
    var sel = window.getSelection();
    if (!sel.rangeCount) return null;
    var n = sel.anchorNode;
    while (n && n !== ed) {
      if (n.nodeName === 'A') return n;
      n = n.parentNode;
    }
    return null;
  }

  function state() {
    var block = String(document.queryCommandValue('formatBlock') || '').toLowerCase();
    var a = currentLink();
    return {
      link: a ? { href: a.getAttribute('href') || '', text: a.textContent || '' } : null,
      selText: String(window.getSelection()).slice(0, 500),
      bold: document.queryCommandState('bold'),
      italic: document.queryCommandState('italic'),
      underline: document.queryCommandState('underline'),
      ul: document.queryCommandState('insertUnorderedList'),
      ol: document.queryCommandState('insertOrderedList'),
      heading: block === 'h3',
      align: document.queryCommandState('justifyCenter') ? 'center'
           : document.queryCommandState('justifyRight') ? 'right' : 'left'
    };
  }

  function changed() {
    ed.classList.toggle('empty', isEmpty());
    post({ type: 'change', html: isEmpty() ? '' : ed.innerHTML, text: ed.innerText.trim() });
    post({ type: 'state', state: state() });
  }

  // Remember the selection so toolbar taps (outside the WebView) apply to it.
  var saved = null;
  document.addEventListener('selectionchange', function () {
    var sel = window.getSelection();
    if (sel.rangeCount && ed.contains(sel.anchorNode)) {
      saved = sel.getRangeAt(0).cloneRange();
      post({ type: 'state', state: state() });
    }
  });

  ed.addEventListener('input', changed);

  // Paste as plain text so foreign styles/markup don't leak into the text.
  // A pasted web address becomes a clickable link right away.
  ed.addEventListener('paste', function (e) {
    e.preventDefault();
    var text = (e.clipboardData || window.clipboardData).getData('text/plain');
    var t = text.trim();
    if (/^(https?:\\/\\/|www\\.)[^\\s<>"]+$/i.test(t) && !currentLink()) {
      var href = /^www\\./i.test(t) ? 'https://' + t : t;
      document.execCommand('insertHTML', false,
        '<a href="' + esc(href) + '">' + esc(t) + '</a>&nbsp;');
    } else {
      document.execCommand('insertText', false, text);
    }
  });

  function restore() {
    ed.focus();
    if (saved) {
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(saved);
    }
  }

  function selectNode(node, contentsOnly) {
    var r = document.createRange();
    if (contentsOnly) r.selectNodeContents(node); else r.selectNode(node);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // Insert a link (replacing the selection) or update the one at the cursor
  window.bspLink = function (url, text) {
    restore();
    var a = currentLink();
    if (a) selectNode(a, false);
    document.execCommand('insertHTML', false,
      '<a href="' + esc(url) + '">' + esc(text) + '</a>' + (a ? '' : '&nbsp;'));
    changed();
  };

  // Turn the link at the cursor back into plain text
  window.bspUnlink = function () {
    restore();
    var a = currentLink();
    if (a) {
      selectNode(a, true);
      document.execCommand('unlink', false, null);
    }
    changed();
  };

  window.bspExec = function (cmd) {
    restore();
    if (cmd === 'heading') {
      document.execCommand('formatBlock', false, state().heading ? 'p' : 'h3');
    } else {
      document.execCommand(cmd, false, null);
    }
    changed();
  };

  ed.classList.toggle('empty', isEmpty());
})();
true;
</script>
</body></html>`;

export default function RichTextEditor({ initialHtml, placeholder, onChange }: Props) {
  const webRef = useRef<WebViewHandle>(null);
  const [fmt, setFmt] = useState<FormatState>(EMPTY_STATE);

  // Built once per mount; later edits live in the WebView, not in this string.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const html = useMemo(
    () => buildEditorHtml(initialHtml, placeholder ?? "Start writing your article..."),
    [],
  );

  const exec = (cmd: string) => webRef.current?.injectJavaScript(`window.bspExec(${JSON.stringify(cmd)}); true;`);

  // --- Links ---
  const [linkDlg, setLinkDlg] = useState<{ url: string; text: string; editing: boolean } | null>(
    null,
  );

  const openLinkDialog = () => {
    const sel = fmt.selText.trim();
    if (fmt.link) {
      // Cursor is in a link: edit its address or its text
      setLinkDlg({ url: fmt.link.href, text: fmt.link.text, editing: true });
    } else if (looksLikeUrl(sel)) {
      // A selected web address: keep it as the target, ask for descriptive text
      setLinkDlg({ url: sel, text: "", editing: false });
    } else {
      // Selected words (or nothing): they become the clickable text
      setLinkDlg({ url: "", text: sel, editing: false });
    }
  };

  const saveLink = () => {
    if (!linkDlg) return;
    const href = normalizeLinkUrl(linkDlg.url);
    if (!href) {
      Alert.alert(
        "Check the link",
        "Enter a web address (like example.com or https://example.com), an email address, or tel: phone number.",
      );
      return;
    }
    const text = linkDlg.text.trim() || linkDlg.url.trim();
    webRef.current?.injectJavaScript(
      `window.bspLink(${JSON.stringify(href)}, ${JSON.stringify(text)}); true;`,
    );
    setLinkDlg(null);
  };

  const removeLink = () => {
    webRef.current?.injectJavaScript(`window.bspUnlink(); true;`);
    setLinkDlg(null);
  };

  const onMessage = (e: WebViewMessageEvent) => {
    try {
      const msg = JSON.parse(e.nativeEvent.data);
      if (msg.type === "change") onChange(msg.html, msg.text);
      else if (msg.type === "state") setFmt({ ...EMPTY_STATE, ...msg.state });
    } catch {
      // ignore malformed messages
    }
  };

  return (
    <View style={styles.wrapper}>
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="always"
        style={styles.toolbar}
        contentContainerStyle={styles.toolbarContent}
      >
        <ToolBtn label="B" a11y="Bold" active={fmt.bold} onPress={() => exec("bold")} textStyle={{ fontWeight: "bold" }} />
        <ToolBtn label="I" a11y="Italic" active={fmt.italic} onPress={() => exec("italic")} textStyle={{ fontStyle: "italic" }} />
        <ToolBtn label="U" a11y="Underline" active={fmt.underline} onPress={() => exec("underline")} textStyle={{ textDecorationLine: "underline" }} />
        <ToolBtn label="H" a11y="Heading" active={fmt.heading} onPress={() => exec("heading")} textStyle={{ fontWeight: "bold" }} />
        <ToolBtn label="🔗" a11y={fmt.link ? "Edit link" : "Add link"} active={!!fmt.link} onPress={openLinkDialog} />
        <Divider />
        <ToolBtn label="•≡" a11y="Bulleted list" active={fmt.ul} onPress={() => exec("insertUnorderedList")} />
        <ToolBtn label="1." a11y="Numbered list" active={fmt.ol} onPress={() => exec("insertOrderedList")} />
        <Divider />
        <ToolBtn label={<AlignIcon align="left" />} a11y="Align left" active={fmt.align === "left"} onPress={() => exec("justifyLeft")} />
        <ToolBtn label={<AlignIcon align="center" />} a11y="Center" active={fmt.align === "center"} onPress={() => exec("justifyCenter")} />
        <ToolBtn label={<AlignIcon align="right" />} a11y="Align right" active={fmt.align === "right"} onPress={() => exec("justifyRight")} />
        <Divider />
        <ToolBtn label="↶" a11y="Undo" onPress={() => exec("undo")} />
        <ToolBtn label="↷" a11y="Redo" onPress={() => exec("redo")} />
      </ScrollView>
      <WebView
        ref={webRef}
        originWhitelist={["*"]}
        source={{ html }}
        onMessage={onMessage}
        style={styles.webview}
        hideKeyboardAccessoryView
        keyboardDisplayRequiresUserAction={false}
        setSupportMultipleWindows={false}
        // The editor never navigates; block anything that tries to.
        onShouldStartLoadWithRequest={(req) => !/^https?:/i.test(req.url)}
      />

      <Modal
        visible={!!linkDlg}
        transparent
        animationType="fade"
        onRequestClose={() => setLinkDlg(null)}
      >
        <View style={styles.dlgBackdrop}>
          <View style={styles.dlg}>
            <Text style={styles.dlgTitle}>{linkDlg?.editing ? "Edit link" : "Add link"}</Text>

            <Text style={styles.dlgLabel}>Link (web address)</Text>
            <TextInput
              style={styles.dlgInput}
              value={linkDlg?.url ?? ""}
              onChangeText={(url) => setLinkDlg((d) => (d ? { ...d, url } : d))}
              placeholder="example.com"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              autoFocus={!linkDlg?.url}
            />

            <Text style={styles.dlgLabel}>Text to show</Text>
            <TextInput
              style={styles.dlgInput}
              value={linkDlg?.text ?? ""}
              onChangeText={(text) => setLinkDlg((d) => (d ? { ...d, text } : d))}
              placeholder="e.g. Read our menu"
              autoFocus={!!linkDlg?.url && !linkDlg?.text}
              returnKeyType="done"
              onSubmitEditing={saveLink}
            />
            <Text style={styles.dlgHint}>
              Readers see this text and tap it to open the link. Leave it empty to show the
              address itself.
            </Text>

            <View style={styles.dlgButtons}>
              {linkDlg?.editing && (
                <Pressable onPress={removeLink} style={styles.dlgBtn}>
                  <Text style={[styles.dlgBtnText, { color: "#ff4757" }]}>Remove link</Text>
                </Pressable>
              )}
              <View style={{ flex: 1 }} />
              <Pressable onPress={() => setLinkDlg(null)} style={styles.dlgBtn}>
                <Text style={styles.dlgBtnText}>Cancel</Text>
              </Pressable>
              <Pressable onPress={saveLink} style={[styles.dlgBtn, styles.dlgBtnPrimary]}>
                <Text style={[styles.dlgBtnText, { color: "#fff" }]}>
                  {linkDlg?.editing ? "Save" : "Add"}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const ToolBtn = ({
  label,
  a11y,
  active,
  onPress,
  textStyle,
}: {
  label: React.ReactNode;
  a11y: string;
  active?: boolean;
  onPress: () => void;
  textStyle?: object;
}) => (
  <TouchableOpacity
    style={[styles.toolBtn, active && styles.toolBtnActive]}
    onPress={onPress}
    accessibilityRole="button"
    accessibilityLabel={a11y}
    accessibilityState={{ selected: !!active }}
  >
    {typeof label === "string" ? (
      <Text style={[styles.toolText, active && styles.toolTextActive, textStyle]}>{label}</Text>
    ) : (
      label
    )}
  </TouchableOpacity>
);

// Three bars drawn with Views: lengths show left / center / right alignment.
const AlignIcon = ({ align }: { align: Align }) => {
  const items = align === "left" ? "flex-start" : align === "right" ? "flex-end" : "center";
  return (
    <View style={{ width: 18, alignItems: items }}>
      {[18, 12, 16, 10].map((w, i) => (
        <View key={i} style={{ width: w, height: 2, backgroundColor: "#333", marginVertical: 1.5 }} />
      ))}
    </View>
  );
};

const Divider = () => <View style={styles.divider} />;

const styles = StyleSheet.create({
  wrapper: {
    flex: 1,
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    overflow: "hidden",
    marginBottom: 15,
  },
  toolbar: {
    flexGrow: 0,
    backgroundColor: "#f6f7f9",
    borderBottomWidth: 1,
    borderBottomColor: "#ddd",
  },
  toolbarContent: { alignItems: "center", paddingHorizontal: 4, paddingVertical: 4 },
  toolBtn: {
    minWidth: 38,
    height: 36,
    paddingHorizontal: 6,
    marginHorizontal: 1,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  toolBtnActive: { backgroundColor: "#d8e7ff" },
  toolText: { fontSize: 17, color: "#333" },
  toolTextActive: { color: "#007bff" },
  divider: { width: 1, height: 22, backgroundColor: "#ddd", marginHorizontal: 4 },
  webview: { flex: 1, backgroundColor: "#fff" },
  dlgBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.4)",
    justifyContent: "center",
    padding: 20,
  },
  dlg: { backgroundColor: "#fff", borderRadius: 12, padding: 18 },
  dlgTitle: { fontSize: 18, fontWeight: "bold", color: "#222", marginBottom: 12 },
  dlgLabel: { fontSize: 13, fontWeight: "600", color: "#555", marginBottom: 4, marginTop: 8 },
  dlgInput: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    padding: 10,
    fontSize: 16,
    backgroundColor: "#f9f9f9",
  },
  dlgHint: { fontSize: 12, color: "#888", marginTop: 6 },
  dlgButtons: { flexDirection: "row", alignItems: "center", marginTop: 18 },
  dlgBtn: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8, marginLeft: 6 },
  dlgBtnPrimary: { backgroundColor: "#007bff" },
  dlgBtnText: { fontSize: 15, fontWeight: "600", color: "#007bff" },
});
