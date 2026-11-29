import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import * as VideoThumbnails from "expo-video-thumbnails";
import RichTextEditor, { normalizeLinkUrl } from "@/components/RichTextEditor";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Image,
  KeyboardAvoidingView,
  Linking,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from "react-native";

// The Accounts tab (social accounts) is hidden for now; set to true to show it.
const SHOW_ACCOUNTS_TAB = false;

// --- Types ---
// A post is one ordered list of blocks. The user can arrange photos, videos,
// documents and pieces of text in any order; the published page follows it.
interface PostMedia {
  id: string;
  kind: "image" | "video";
  uri: string;
  caption: string;
  name: string;
  duration?: number | null; // video length in milliseconds
}

interface DocumentItem {
  id: string;
  kind: "document";
  uri: string;
  caption: string;
  name: string;
  mimeType?: string;
}

interface TextItem {
  id: string;
  kind: "text";
  html: string; // formatted body from the editor
  text: string; // plain-text version, for previews and empty checks
}

type PostItem = PostMedia | DocumentItem | TextItem;
type ItemKind = PostItem["kind"];

const KIND_LABEL: Record<ItemKind, string> = {
  image: "Photo",
  video: "Video",
  document: "Document",
  text: "Text",
};
const KIND_PLURAL: Record<ItemKind, string> = {
  image: "photos",
  video: "videos",
  document: "documents",
  text: "text pieces",
};

const isMedia = (i: PostItem): i is PostMedia => i.kind === "image" || i.kind === "video";
const isTextEmpty = (t: TextItem) => !t.text.trim();

// Short label for a block: caption, file name, or start of the text
const itemLabel = (i: PostItem) =>
  i.kind === "text"
    ? i.text.trim().replace(/\s+/g, " ").slice(0, 80) || "Empty text"
    : i.caption.trim() || i.name;

// Stable ids let items be removed without React mixing up the
// captions of the cards that remain.
const makeId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const withId = <T extends object>(item: T): T & { id: string } => ({
  ...item,
  id: (item as { id?: string }).id || makeId(),
});

// Documents: plain text, Microsoft Word, Word-compatible formats, and PDF.
const DOCUMENT_MIME_TYPES = [
  "text/plain",
  "application/pdf",
  "application/msword", // .doc, .dot
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // .docx
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template", // .dotx
  "application/vnd.ms-word.document.macroEnabled.12", // .docm
  "application/rtf",
  "text/rtf",
  "application/vnd.oasis.opendocument.text", // .odt
];
const DOCUMENT_EXTENSIONS = [
  "txt",
  "pdf",
  "doc",
  "docx",
  "docm",
  "dot",
  "dotx",
  "rtf",
  "odt",
];

// Some file managers ignore the MIME filter, so check what was picked.
const isAllowedDocument = (name: string, mimeType?: string | null) => {
  const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
  return (
    DOCUMENT_EXTENSIONS.includes(ext) ||
    (!!mimeType && DOCUMENT_MIME_TYPES.includes(mimeType))
  );
};

const UPLOAD_URL = "https://datacommlab.com/scripts/test3.php";

// Expo SDK 58 replaces the global fetch with expo/fetch, which rejects React
// Native's { uri, name, type } file parts ("Unsupported FormDataPart
// implementation"). XMLHttpRequest is still React Native's own and streams
// those files from disk, so large videos aren't loaded into memory.
const postFormData = (url: string, body: FormData): Promise<any> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    // Don't set Content-Type: it must include the multipart boundary,
    // which is added automatically.
    xhr.setRequestHeader("X-Requested-With", "XMLHttpRequest");
    xhr.onload = () => {
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch {
        reject(new Error(`Unexpected server response (HTTP ${xhr.status}).`));
      }
    };
    xhr.onerror = () =>
      reject(new Error("Network error. Please check your connection and try again."));
    xhr.ontimeout = () => reject(new Error("The upload timed out. Please try again."));
    xhr.send(body);
  });

const formatDuration = (ms?: number | null) => {
  if (!ms) return "";
  const total = Math.round(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
};

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// Wrap each line of old plain-text articles in a paragraph
const plainTextToHtml = (text: string) =>
  text
    .split("\n")
    .map((line) => `<p>${escapeHtml(line) || "<br>"}</p>`)
    .join("");

// Links from the old Links table become one piece of text with a clickable
// list, so removing that table doesn't lose anything in a saved draft.
const linksToTextItem = (links: { url?: string; caption?: string }[]): TextItem | null => {
  const valid = links
    .map((l) => ({ href: normalizeLinkUrl(l.url || ""), label: (l.caption || l.url || "").trim() }))
    .filter((l): l is { href: string; label: string } => !!l.href);
  if (!valid.length) return null;
  const html =
    "<ul>" +
    valid.map((l) => `<li><a href="${escapeHtml(l.href)}">${escapeHtml(l.label)}</a></li>`).join("") +
    "</ul>";
  return { id: makeId(), kind: "text", html, text: valid.map((l) => l.label).join("\n") };
};

// Turn a draft saved by an older version (separate media / document /
// article / link lists) into the single ordered list of blocks.
const migrateDraftItems = (d: any): PostItem[] => {
  const oldLinks = linksToTextItem(Array.isArray(d.linkList) ? d.linkList : []);
  if (Array.isArray(d.items)) {
    const items: PostItem[] = d.items.map(withId);
    return oldLinks ? [...items, oldLinks] : items;
  }
  const items: PostItem[] = [];
  for (const m of d.mediaList || []) {
    items.push(withId({ ...m, kind: m.kind || (m.type === "video" ? "video" : "image") }));
  }
  const oldArticles: { title?: string; html?: string; text?: string }[] = Array.isArray(d.articles)
    ? d.articles
    : typeof d.article === "string" && d.article.trim()
      ? [{ html: plainTextToHtml(d.article), text: d.article }]
      : [];
  for (const a of oldArticles) {
    // Text pieces have no title; keep an old title as a heading
    const title = (a.title || "").trim();
    const html = (title ? `<h3>${escapeHtml(title)}</h3>` : "") + (a.html || "");
    const text = [title, a.text || ""].filter(Boolean).join("\n");
    if (text.trim()) items.push({ id: makeId(), kind: "text", html, text });
  }
  for (const doc of d.documentList || []) {
    items.push(withId({ ...doc, kind: "document" }));
  }
  if (oldLinks) items.push(oldLinks);
  return items;
};

interface UserProfile {
  fname: string;
  lname: string;
  phone: string;
  email: string;
  weixin: string;
  address: string;
}

export default function BlueSkyApp() {
  const [currentTab, setCurrentTab] = useState("Home");
  const [postTitle, setPostTitle] = useState("");
  const [postDescription, setPostDescription] = useState("");
  const [items, setItems] = useState<PostItem[]>([]);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [removeSheetOpen, setRemoveSheetOpen] = useState(false);
  const [uploading, setUploading] = useState(false);
  // Link to the user's most recent upload (Home screen "View your post")
  const [lastPostUrl, setLastPostUrl] = useState<string | null>(null);
  const [locationEnabled, setLocationEnabled] = useState(true);
  const [loaded, setLoaded] = useState(false);

  const [profile, setProfile] = useState<UserProfile>({
    fname: "",
    lname: "",
    phone: "",
    email: "",
    weixin: "",
    address: "",
  });

  // Load Profile + saved draft on startup
  useEffect(() => {
    const loadData = async () => {
      const savedProfile = await AsyncStorage.getItem("@user_profile");
      const savedSettings = await AsyncStorage.getItem("@location_setting");
      const savedDraft = await AsyncStorage.getItem("@post_draft");
      const savedPostUrl = await AsyncStorage.getItem("@last_post_url");
      if (savedPostUrl) setLastPostUrl(savedPostUrl);
      if (savedProfile) setProfile(JSON.parse(savedProfile));
      if (savedSettings) setLocationEnabled(JSON.parse(savedSettings));
      if (savedDraft) {
        const d = JSON.parse(savedDraft);
        setPostTitle(d.postTitle || "");
        setPostDescription(d.postDescription || "");
        setItems(migrateDraftItems(d));
      }
      setLoaded(true);
      // If a post was created in a previous session, congratulate on return
      maybeShowCongrats();
    };
    loadData();

    // Also congratulate when the user returns to the app (e.g. after viewing
    // the published pages in the browser)
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") maybeShowCongrats();
    });
    return () => sub.remove();
  }, []);

  // Persist the user's current work so it is retained across app restarts
  useEffect(() => {
    if (!loaded) return;
    const draft = {
      postTitle,
      postDescription,
      items,
    };
    AsyncStorage.setItem("@post_draft", JSON.stringify(draft));
  }, [loaded, postTitle, postDescription, items]);

  const showCongrats = () =>
    Alert.alert(
      "Thank You!",
      "You have successfully created your post. Congrats. Your post will stay on our server for 24 hours.\n\n" +
        "We will email you before your post is removed. You may simply respond to our email to keep it longer with us if you want to.\n\n" +
        "Thank you for using Blue Sky Post.",
    );

  // After "View Post" opened the browser: congratulate once on return, then
  // clear the flag
  const maybeShowCongrats = async () => {
    const flag = await AsyncStorage.getItem("@show_congrats");
    if (flag === "1") {
      await AsyncStorage.removeItem("@show_congrats");
      showCongrats();
    }
  };

  const saveProfile = async (newProfile: UserProfile) => {
    setProfile(newProfile);
    await AsyncStorage.setItem("@user_profile", JSON.stringify(newProfile));
  };

  const toggleLocation = async (val: boolean) => {
    setLocationEnabled(val);
    await AsyncStorage.setItem("@location_setting", JSON.stringify(val));
  };

  // --- Core Functions ---
  const pickMediaByType = async (mediaTypes: ImagePicker.MediaType) => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes,
      allowsMultipleSelection: true,
      quality: 0.8,
    });
    if (!result.canceled) {
      const newItems: PostMedia[] = result.assets.map((asset) => {
        const kind = asset.type === "video" ? "video" : "image";
        return {
          id: makeId(),
          kind,
          uri: asset.uri,
          caption: "",
          name:
            asset.fileName ||
            asset.uri.split("/").pop() ||
            (kind === "video" ? "upload.mp4" : "upload.jpg"),
          duration: asset.duration,
        };
      });
      setItems((prev) => [...prev, ...newItems]);
    }
  };

  // Photo icon: show only photos
  const pickPhotos = () => pickMediaByType("images");
  // Video icon: show only videos
  const pickVideos = () => pickMediaByType("videos");

  // --- Text pieces ---
  // Text icon: add a new piece of text at the end and open the editor
  const newText = () => {
    const item: TextItem = { id: makeId(), kind: "text", html: "", text: "" };
    setItems((prev) => [...prev, item]);
    setEditingTextId(item.id);
    setCurrentTab("Text");
  };

  const editText = (id: string) => {
    if (uploading) return;
    setEditingTextId(id);
    setCurrentTab("Text");
  };

  const updateItem = (id: string, patch: Partial<PostItem>) =>
    setItems((prev) => prev.map((i) => (i.id === id ? ({ ...i, ...patch } as PostItem) : i)));

  // Leaving the editor discards a piece of text that is still empty
  const closeText = () => {
    setItems((prev) =>
      prev.filter((i) => i.id !== editingTextId || i.kind !== "text" || !isTextEmpty(i)),
    );
    setEditingTextId(null);
    setCurrentTab("Home");
  };

  // Remove one block. Written text can't be recovered, so confirm that.
  const removeItem = (id: string, after?: () => void) => {
    const item = items.find((i) => i.id === id);
    if (!item) return;
    const doRemove = () => {
      setItems((prev) => prev.filter((i) => i.id !== id));
      after?.();
    };
    if (item.kind === "text" && !isTextEmpty(item)) {
      Alert.alert(
        "Delete this text?",
        `"${itemLabel(item).slice(0, 60)}…" will be deleted. This can't be undone.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Delete", style: "destructive", onPress: doRemove },
        ],
      );
    } else {
      doRemove();
    }
  };

  // Remove all blocks of the chosen kinds (picked in the Remove sheet)
  const removeKinds = (kinds: ItemKind[]) =>
    setItems((prev) => prev.filter((i) => !kinds.includes(i.kind)));

  // Move a block from one position to another (the published post follows)
  const moveItem = (from: number, to: number) =>
    setItems((prev) => {
      if (to < 0 || to >= prev.length || from === to) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });

  // Long-press any block (or tap "Arrange") to open the arrange screen
  const [arrangeFocusId, setArrangeFocusId] = useState<string | null>(null);
  const openArrange = (id?: string) => {
    if (uploading || items.length < 2) return;
    setArrangeFocusId(id ?? null);
    setCurrentTab("Arrange");
  };

  // Pick one or more documents: plain text, Word / Word-compatible, or PDF
  const pickDocuments = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: DOCUMENT_MIME_TYPES,
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets?.length) return;

      const accepted: DocumentItem[] = [];
      const rejected: string[] = [];
      for (const asset of result.assets) {
        const name = asset.name || "document";
        if (isAllowedDocument(name, asset.mimeType)) {
          accepted.push({
            id: makeId(),
            kind: "document",
            uri: asset.uri,
            caption: "",
            name,
            mimeType: asset.mimeType || "application/octet-stream",
          });
        } else {
          rejected.push(name);
        }
      }

      if (accepted.length) setItems((prev) => [...prev, ...accepted]);
      if (rejected.length) {
        Alert.alert(
          "Some files were not added",
          `Only plain text, Word (or Word-compatible) and PDF documents can be attached:\n\n${rejected.join("\n")}`,
        );
      }
    } catch (err: any) {
      console.error("Document picker error:", err);
      Alert.alert("Error", `Failed to pick document: ${err.message || "Unknown error"}`);
    }
  };

  const uploadToDCL = async () => {
    // Profile is required before posting
    if (
      !profile.fname.trim() ||
      !profile.lname.trim() ||
      !profile.email.trim() ||
      !profile.phone.trim()
    ) {
      Alert.alert(
        "Profile Incomplete",
        "Please enter your first name, last name, email, and phone in your Profile before posting. All four fields are required.",
      );
      return;
    }

    const postItems = items.filter((i) => i.kind !== "text" || !isTextEmpty(i));
    if (postItems.length === 0) return;
    setUploading(true);

    // Only registered users can post; unregistered users get a link to register
    const askToRegister = (registerUrl: string) =>
      Alert.alert(
        "Registration Required",
        `Please register with Blue Sky Post before posting. Use the same email as in your profile (${profile.email.trim()}).`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Register", onPress: () => Linking.openURL(registerUrl) },
        ],
      );

    try {
      // Check registration first, so large files aren't sent for nothing
      const check = new FormData();
      check.append("action", "check_user");
      check.append("fname", profile.fname);
      check.append("lname", profile.lname);
      check.append("email", profile.email.trim());
      check.append("phone", profile.phone);
      const checked = await postFormData(UPLOAD_URL, check);
      if (!checked.ok) throw new Error(checked.error);
      if (!checked.registered) {
        askToRegister(checked.register_url);
        return;
      }

      const formData = new FormData();
      formData.append("action", "upload");

      // Append Post Title and Description
      formData.append("post_title", postTitle);
      formData.append("post_description", postDescription);

      // Append Profile
      Object.keys(profile).forEach((key) => {
        formData.append(key, profile[key as keyof UserProfile]);
      });
      formData.append("use_location", locationEnabled ? "1" : "0");

      // Each block keeps its own numbered fields (file_N, document_N,
      // text_html_N); post_order lists them in the order the user arranged.
      const order: { type: "media" | "document" | "text"; index: number }[] = [];
      let mediaIndex = 0;
      let docIndex = 0;
      let textIndex = 0;
      for (const item of postItems) {
        if (isMedia(item)) {
          const file = {
            uri: item.uri,
            type: item.kind === "video" ? "video/mp4" : "image/jpeg",
            name: item.name,
          } as any;
          formData.append(`file_${mediaIndex}`, file);
          formData.append(`caption_${mediaIndex}`, item.caption);
          order.push({ type: "media", index: mediaIndex++ });
        } else if (item.kind === "document") {
          const file = {
            uri: item.uri,
            type: item.mimeType || "application/octet-stream",
            name: item.name,
          } as any;
          formData.append(`document_${docIndex}`, file);
          formData.append(`document_caption_${docIndex}`, item.caption);
          order.push({ type: "document", index: docIndex++ });
        } else {
          // Formatted HTML; the server sanitizes it before publishing
          formData.append(`text_html_${textIndex}`, item.html);
          order.push({ type: "text", index: textIndex++ });
        }
      }
      formData.append("post_order", JSON.stringify(order));


      const result = await postFormData(UPLOAD_URL, formData);
      if (result.ok) {
        // The user's content is intentionally retained (not cleared).
        // Remember the link for the Home screen's "View your post" button.
        setLastPostUrl(result.url);
        AsyncStorage.setItem("@last_post_url", result.url);
        // SUCCESS ALERT WITH ACTION BUTTON. A post whose title matches one of
        // the user's earlier posts replaces it (same link).
        // The congratulations come after this alert, never on top of it:
        // View Post leaves the app, so they're shown on return (flag);
        // Done shows them right away.
        const updated = result.action === "updated";
        Alert.alert(
          updated ? "Post Updated!" : "Post Live!",
          updated
            ? "Your post with this title has been updated. Its link stays the same."
            : "Your post is ready to view.",
          [
            {
              text: "View Post",
              onPress: async () => {
                await AsyncStorage.setItem("@show_congrats", "1");
                Linking.openURL(result.url);
              },
            },
            { text: "Done", style: "cancel", onPress: showCongrats },
          ],
          { cancelable: false },
        );
      } else if (result.registered === false && result.register_url) {
        askToRegister(result.register_url);
      } else {
        throw new Error(result.error);
      }
    } catch (e: any) {
      Alert.alert("Upload Failed", e.message);
    } finally {
      setUploading(false);
    }
  };

  // --- Sub-Views ---
  const renderHome = () => (
    <ScrollView style={styles.content}>
      {/* Post Title and Description */}
      <View style={styles.postHeader}>
        <TextInput
          style={styles.titleInput}
          placeholder="Enter post title..."
          value={postTitle}
          onChangeText={setPostTitle}
          maxLength={100}
        />
        <TextInput
          style={styles.descriptionInput}
          placeholder="Enter post description..."
          value={postDescription}
          onChangeText={setPostDescription}
          multiline
          maxLength={500}
        />
      </View>

      {/* Toolbar: Photo, Video, Document, Text, Upload, View (your post) */}
      <View style={styles.iconBar}>
        <IconBtn icon="📷" label="Photo" onPress={pickPhotos} />
        <IconBtn icon="🎬" label="Video" onPress={pickVideos} />
        <IconBtn icon="📄" label="Document" onPress={pickDocuments} />
        <IconBtn icon="📝" label="Text" onPress={newText} disabled={uploading} />
        <IconBtn
          icon="⬆️"
          label="Upload"
          onPress={uploadToDCL}
          loading={uploading}
          disabled={uploading}
        />
        {/* Opens the most recent upload; greyed out until there is one */}
        <IconBtn
          icon="🌐"
          label="View"
          a11yLabel="View your post online"
          onPress={() => lastPostUrl && Linking.openURL(lastPostUrl)}
          disabled={!lastPostUrl || uploading}
        />
      </View>

      {/* The post: text, photos, videos and documents in the user's order.
          Hold any block (or tap Arrange) to move it. */}
      {items.length > 0 && (
        <SectionHeader
          title="Your Post"
          count={items.length}
          onRemoveAll={() => setRemoveSheetOpen(true)}
          onArrange={() => openArrange()}
          disabled={uploading}
        />
      )}
      {items.length > 1 && (
        <Text style={styles.sectionHint}>
          Hold any item to move it up or down. Tap text to edit it.
        </Text>
      )}
      {items.map((item) => {
        const hold = {
          onLongPress: () => openArrange(item.id),
          delayLongPress: 500,
          accessibilityHint: "Hold to rearrange the post",
        };
        const remove = (
          <RemoveBtn
            label={`Remove ${KIND_LABEL[item.kind].toLowerCase()} ${itemLabel(item)}`}
            onPress={() => removeItem(item.id)}
            disabled={uploading}
          />
        );

        if (item.kind === "text") {
          return (
            <View key={item.id} style={styles.textCard}>
              <Pressable
                {...hold}
                onPress={() => editText(item.id)}
                disabled={uploading}
                accessibilityRole="button"
                accessibilityLabel={`Edit text: ${itemLabel(item)}`}
                style={styles.textCardBody}
              >
                <Text style={styles.textCardText} numberOfLines={5}>
                  {item.text.trim()}
                </Text>
                <Text style={styles.textCardEdit}>Tap to edit</Text>
              </Pressable>
              {remove}
            </View>
          );
        }

        if (item.kind === "document") {
          return (
            <View key={item.id} style={styles.mediaCard}>
              <Pressable {...hold} style={styles.documentPreview}>
                <Text style={styles.documentIcon}>📄</Text>
                <Text style={styles.documentFileName} numberOfLines={1}>
                  {item.name}
                </Text>
              </Pressable>
              {remove}
              <TextInput
                style={styles.input}
                placeholder="Add document name, title, author, or description (optional)..."
                value={item.caption}
                onChangeText={(t) => updateItem(item.id, { caption: t })}
              />
            </View>
          );
        }

        return (
          <View key={item.id} style={styles.mediaCard}>
            <Pressable {...hold}>
              {item.kind === "video" ? (
                <VideoThumbnail video={item} />
              ) : (
                <Image source={{ uri: item.uri }} style={styles.preview} />
              )}
            </Pressable>
            {remove}
            <TextInput
              style={styles.input}
              placeholder="Add caption..."
              value={item.caption}
              onChangeText={(t) => updateItem(item.id, { caption: t })}
            />
          </View>
        );
      })}
    </ScrollView>
  );

  // Text editor: formatted text with links (no title)
  const renderText = () => {
    const t = items.find((x) => x.id === editingTextId);
    if (!t || t.kind !== "text") return null;
    return (
      <View style={styles.content}>
        <View style={styles.articleHeader}>
          <Text style={styles.articleHeaderTitle}>Text</Text>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <TouchableOpacity
              style={styles.articleDeleteBtn}
              onPress={() => removeItem(t.id, closeText)}
              accessibilityRole="button"
              accessibilityLabel="Delete this text"
            >
              <Text style={styles.articleDeleteText}>Delete</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.articleDoneBtn} onPress={closeText}>
              <Text style={styles.btnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
        <RichTextEditor
          key={t.id}
          initialHtml={t.html}
          placeholder="Start writing..."
          onChange={(html, text) => updateItem(t.id, { html, text })}
        />
      </View>
    );
  };

  const renderProfile = () => (
    <ScrollView
      style={styles.content}
      contentContainerStyle={{ paddingBottom: 300 }}
      keyboardShouldPersistTaps="handled"
    >
      {/* Table-like rows */}
      <View style={styles.profileRow}>
        <Text style={styles.compactLabel}>First Name:</Text>
        <TextInput
          style={styles.compactInput}
          value={profile.fname}
          onChangeText={(t) => saveProfile({ ...profile, fname: t })}
        />
      </View>

      <View style={styles.profileRow}>
        <Text style={styles.compactLabel}>Last Name:</Text>
        <TextInput
          style={styles.compactInput}
          value={profile.lname}
          onChangeText={(t) => saveProfile({ ...profile, lname: t })}
        />
      </View>

      <View style={styles.profileRow}>
        <Text style={styles.compactLabel}>Mobile:</Text>
        <TextInput
          style={styles.compactInput}
          keyboardType="phone-pad"
          value={profile.phone}
          onChangeText={(t) => saveProfile({ ...profile, phone: t })}
        />
      </View>

      <View style={styles.profileRow}>
        <Text style={styles.compactLabel}>Email:</Text>
        <TextInput
          style={styles.compactInput}
          keyboardType="email-address"
          value={profile.email}
          onChangeText={(t) => saveProfile({ ...profile, email: t })}
        />
      </View>

      <View style={styles.profileRow}>
        <Text style={styles.compactLabel}>Weixin ID:</Text>
        <TextInput
          style={styles.compactInput}
          value={profile.weixin}
          onChangeText={(t) => saveProfile({ ...profile, weixin: t })}
        />
      </View>

      {/* Address gets a bit more space but keeps the label to the left */}
      <View
        style={[
          styles.profileRow,
          { alignItems: "flex-start", paddingTop: 10 },
        ]}
      >
        <Text style={styles.compactLabel}>Address:</Text>
        <TextInput
          style={[
            styles.compactInput,
            { height: 60, textAlignVertical: "top" },
          ]}
          multiline
          value={profile.address}
          onChangeText={(t) => saveProfile({ ...profile, address: t })}
        />
      </View>

      {/* Big spacer at the bottom allows scrolling the address to the top of the screen */}
      <View style={{ height: 400 }} />
    </ScrollView>
  );

  const renderSettings = () => (
    <View style={styles.content}>
      <View style={styles.row}>
        <Text style={styles.label}>Allow Location Sharing</Text>
        <Switch value={locationEnabled} onValueChange={toggleLocation} />
      </View>
      <Text style={styles.helpText}>
        When enabled, your postcard will show where it was uploaded from.
      </Text>
    </View>
  );

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.container}
    >
      {/* 1. Header */}
      <View style={styles.header}>
        <Text
          style={styles.headerText}
          onPress={() => Linking.openURL("https://datacommlab.com")}
        >
          Data Communications Lab -{" "}
          <Text style={{ color: "#007bff" }}>Blue Sky Post</Text>
        </Text>
      </View>

      {/* 2. Content Area */}
      {currentTab === "Home" && renderHome()}
      {currentTab === "Text" && renderText()}
      {currentTab === "Arrange" && (
        <ArrangeItems
          items={items}
          focusId={arrangeFocusId}
          onMove={moveItem}
          onDone={() => setCurrentTab("Home")}
        />
      )}
      <RemoveSheet
        visible={removeSheetOpen}
        items={items}
        onClose={() => setRemoveSheetOpen(false)}
        onRemove={(kinds) => {
          setRemoveSheetOpen(false);
          removeKinds(kinds);
        }}
      />
      {currentTab === "Profile" && renderProfile()}
      {currentTab === "Settings" && renderSettings()}
      {SHOW_ACCOUNTS_TAB && currentTab === "Accounts" && (
        <View style={styles.content}>
          <Text>My Social Accounts (Placeholder)</Text>
        </View>
      )}

      {/* 3. Footer Navigation */}
      <View style={styles.footer}>
        <Tab
          icon="🖼️"
          label="Home"
          active={currentTab === "Home"}
          onPress={() => setCurrentTab("Home")}
        />
        <Tab
          icon="👤"
          label="Profile"
          active={currentTab === "Profile"}
          onPress={() => setCurrentTab("Profile")}
        />
        {SHOW_ACCOUNTS_TAB && (
          <Tab
            icon="🔑"
            label="Accounts"
            active={currentTab === "Accounts"}
            onPress={() => setCurrentTab("Accounts")}
          />
        )}
        <Tab
          icon="⚙️"
          label="Settings"
          active={currentTab === "Settings"}
          onPress={() => setCurrentTab("Settings")}
        />
      </View>
    </KeyboardAvoidingView>
  );
}

// --- Components ---
// a11yLabel: fuller name for screen readers when the visible label is short
const IconBtn = ({ icon, label, a11yLabel, onPress, loading, disabled }: any) => (
  <TouchableOpacity
    // Greyed out when disabled, except while showing the upload spinner
    style={[styles.iconBtn, disabled && !loading && styles.iconBtnDisabled]}
    onPress={onPress}
    disabled={disabled}
    accessibilityRole="button"
    accessibilityLabel={a11yLabel || label}
    accessibilityState={{ disabled: !!disabled }}
  >
    {loading ? (
      <ActivityIndicator color="#007bff" />
    ) : (
      <Text style={styles.iconGlyph}>{icon}</Text>
    )}
    <Text style={styles.iconLabel}>{label}</Text>
  </TouchableOpacity>
);

// Still frame from a video, with a ▶ badge and its length. Generated on
// display (not stored) so drafts still get thumbnails after the cache is
// cleared. Falls back to a 🎬 placeholder while loading or if it fails.
const useVideoThumbnail = (videoUri: string) => {
  const [thumbUri, setThumbUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setThumbUri(null);
    setFailed(false);
    if (!videoUri) return; // not a video
    (async () => {
      // Try 1s in (skips black first frames); very short clips fall back to 0.
      for (const time of [1000, 0]) {
        try {
          const { uri } = await VideoThumbnails.getThumbnailAsync(videoUri, {
            time,
            quality: 0.7,
          });
          if (!cancelled) setThumbUri(uri);
          return;
        } catch {
          // try the next time offset
        }
      }
      if (!cancelled) setFailed(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [videoUri]);

  return { thumbUri, failed };
};

const VideoThumbnail = ({ video }: { video: PostMedia }) => {
  const { thumbUri, failed } = useVideoThumbnail(video.uri);
  const duration = formatDuration(video.duration);

  if (!thumbUri) {
    return (
      <View style={styles.videoPreview}>
        {failed ? (
          <Text style={styles.videoIcon}>🎬</Text>
        ) : (
          <ActivityIndicator color="#fff" />
        )}
        <Text style={styles.videoName} numberOfLines={1}>
          {video.name}
        </Text>
        {!!duration && <Text style={styles.videoDuration}>{duration}</Text>}
      </View>
    );
  }

  return (
    <View>
      <Image source={{ uri: thumbUri }} style={styles.preview} />
      <View style={styles.videoPlayBadge} pointerEvents="none">
        <Text style={styles.videoPlayIcon}>▶</Text>
      </View>
      {!!duration && (
        <View style={styles.videoDurationBadge} pointerEvents="none">
          <Text style={styles.videoDurationBadgeText}>{duration}</Text>
        </View>
      )}
    </View>
  );
};

// --- Arrange photos & videos ---
const ARRANGE_ROW_H = 72;

// Small square thumbnail for an arrange row
const ItemThumbSmall = ({ item }: { item: PostItem }) => {
  const isVideo = item.kind === "video";
  // Hooks can't be conditional, so only videos pass a real uri.
  const { thumbUri } = useVideoThumbnail(item.kind === "video" ? item.uri : "");
  if (item.kind === "text" || item.kind === "document") {
    return (
      <View style={[styles.arrangeThumb, styles.arrangeThumbPlain]}>
        <Text style={{ fontSize: 24 }}>{item.kind === "text" ? "📝" : "📄"}</Text>
      </View>
    );
  }
  const src = isVideo ? thumbUri : item.uri;
  return (
    <View style={styles.arrangeThumb}>
      {src ? (
        <Image source={{ uri: src }} style={styles.arrangeThumbImg} />
      ) : (
        <Text style={{ fontSize: 22 }}>🎬</Text>
      )}
      {isVideo && (
        <View style={styles.arrangeThumbBadge}>
          <Text style={styles.arrangeThumbBadgeText}>▶</Text>
        </View>
      )}
    </View>
  );
};

// One row: thumbnail, label, ▲ ▼ buttons, and a ≡ handle to drag
const ArrangeRow = ({
  item,
  index,
  count,
  offset,
  dragging,
  focused,
  dragY,
  onDragStart,
  onDragMove,
  onDragEnd,
  onMove,
}: {
  item: PostItem;
  index: number;
  count: number;
  offset: number;
  dragging: boolean;
  focused: boolean;
  dragY: Animated.Value;
  onDragStart: (index: number) => void;
  onDragMove: (dy: number) => void;
  onDragEnd: () => void;
  onMove: (from: number, to: number) => void;
}) => {
  // PanResponder is created once, so read the latest props through a ref.
  const latest = useRef({ index, onDragStart, onDragMove, onDragEnd });
  latest.current = { index, onDragStart, onDragMove, onDragEnd };

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => latest.current.onDragStart(latest.current.index),
      onPanResponderMove: (_, g) => latest.current.onDragMove(g.dy),
      onPanResponderRelease: () => latest.current.onDragEnd(),
      onPanResponderTerminate: () => latest.current.onDragEnd(),
    }),
  ).current;

  const kind = KIND_LABEL[item.kind];
  const label = itemLabel(item);

  return (
    <Animated.View
      style={[
        styles.arrangeRow,
        focused && styles.arrangeRowFocused,
        dragging
          ? [styles.arrangeRowDragging, { transform: [{ translateY: dragY }, { scale: 1.03 }] }]
          : { transform: [{ translateY: offset }] },
      ]}
    >
      <Text style={styles.arrangeIndex}>{index + 1}</Text>
      <ItemThumbSmall item={item} />
      <View style={{ flex: 1, marginLeft: 10 }}>
        <Text style={styles.arrangeKind}>
          {kind}
          {item.kind === "video" && item.duration ? ` · ${formatDuration(item.duration)}` : ""}
        </Text>
        <Text style={styles.arrangeLabel} numberOfLines={1}>
          {label}
        </Text>
      </View>
      <TouchableOpacity
        style={styles.arrangeArrow}
        onPress={() => onMove(index, index - 1)}
        disabled={index === 0}
        accessibilityRole="button"
        accessibilityLabel={`Move ${kind.toLowerCase()} ${index + 1} up`}
      >
        <Text style={[styles.arrangeArrowText, index === 0 && styles.arrangeArrowDisabled]}>▲</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.arrangeArrow}
        onPress={() => onMove(index, index + 1)}
        disabled={index === count - 1}
        accessibilityRole="button"
        accessibilityLabel={`Move ${kind.toLowerCase()} ${index + 1} down`}
      >
        <Text
          style={[styles.arrangeArrowText, index === count - 1 && styles.arrangeArrowDisabled]}
        >
          ▼
        </Text>
      </TouchableOpacity>
      <View
        style={styles.arrangeHandle}
        {...responder.panHandlers}
        accessibilityLabel="Drag to reorder"
      >
        <Text style={styles.arrangeHandleText}>≡</Text>
      </View>
    </Animated.View>
  );
};

const ArrangeItems = ({
  items,
  focusId,
  onMove,
  onDone,
}: {
  items: PostItem[];
  focusId: string | null;
  onMove: (from: number, to: number) => void;
  onDone: () => void;
}) => {
  const dragY = useRef(new Animated.Value(0)).current;
  // Ref for gesture callbacks (always current) + state for rendering.
  const dragRef = useRef<{ from: number; to: number } | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);

  const onDragStart = (index: number) => {
    dragY.setValue(0);
    dragRef.current = { from: index, to: index };
    setDrag(dragRef.current);
  };

  const onDragMove = (dy: number) => {
    const d = dragRef.current;
    if (!d) return;
    dragY.setValue(dy);
    const to = Math.max(0, Math.min(items.length - 1, d.from + Math.round(dy / ARRANGE_ROW_H)));
    if (to !== d.to) {
      dragRef.current = { from: d.from, to };
      setDrag(dragRef.current);
    }
  };

  const onDragEnd = () => {
    const d = dragRef.current;
    dragRef.current = null;
    setDrag(null);
    if (d && d.from !== d.to) onMove(d.from, d.to);
  };

  // While dragging, rows between the start and the target slide to make room.
  const offsetFor = (i: number) => {
    if (!drag || i === drag.from) return 0;
    if (drag.from < drag.to && i > drag.from && i <= drag.to) return -ARRANGE_ROW_H;
    if (drag.from > drag.to && i >= drag.to && i < drag.from) return ARRANGE_ROW_H;
    return 0;
  };

  return (
    <View style={styles.content}>
      <View style={styles.articleHeader}>
        <Text style={styles.articleHeaderTitle}>Arrange Your Post</Text>
        <TouchableOpacity style={styles.articleDoneBtn} onPress={onDone}>
          <Text style={styles.btnText}>Done</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.sectionHint}>
        Drag ≡ to move an item, or tap ▲ ▼. The post shows them in this order.
      </Text>
      <ScrollView scrollEnabled={!drag} contentContainerStyle={{ paddingBottom: 30 }}>
        {items.map((item, index) => (
          <ArrangeRow
            key={item.id}
            item={item}
            index={index}
            count={items.length}
            offset={offsetFor(index)}
            dragging={drag?.from === index}
            focused={item.id === focusId}
            dragY={dragY}
            onDragStart={onDragStart}
            onDragMove={onDragMove}
            onDragEnd={onDragEnd}
            onMove={onMove}
          />
        ))}
      </ScrollView>
    </View>
  );
};

// Bottom sheet for "Remove all": one button per kind present, plus everything.
// (A native alert can't show this many choices on Android.)
const RemoveSheet = ({
  visible,
  items,
  onClose,
  onRemove,
}: {
  visible: boolean;
  items: PostItem[];
  onClose: () => void;
  onRemove: (kinds: ItemKind[]) => void;
}) => {
  const order: ItemKind[] = ["text", "image", "video", "document"];
  const counts = order
    .map((k) => ({ kind: k, n: items.filter((i) => i.kind === k).length }))
    .filter((c) => c.n > 0);

  // Written text can't be recovered, so confirm when it would be deleted
  const choose = (kinds: ItemKind[], title: string) => {
    const losesText = items.some(
      (i) => kinds.includes(i.kind) && i.kind === "text" && !isTextEmpty(i),
    );
    if (!losesText) return onRemove(kinds);
    onClose();
    Alert.alert(`${title}?`, "Your written text will be deleted. This can't be undone.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => onRemove(kinds) },
    ]);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.sheetBackdrop} onPress={onClose}>
        <Pressable style={styles.sheet}>
          <Text style={styles.sheetTitle}>Remove from your post</Text>
          {counts.map(({ kind, n }) => (
            <TouchableOpacity
              key={kind}
              style={styles.sheetBtn}
              onPress={() => choose([kind], `Remove all ${KIND_PLURAL[kind]}`)}
            >
              <Text style={styles.sheetBtnText}>
                Remove all {KIND_PLURAL[kind]} ({n})
              </Text>
            </TouchableOpacity>
          ))}
          {counts.length > 1 && (
            <TouchableOpacity
              style={styles.sheetBtn}
              onPress={() => choose(counts.map((c) => c.kind), "Remove everything")}
            >
              <Text style={styles.sheetBtnText}>Remove everything ({items.length})</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.sheetCancel} onPress={onClose}>
            <Text style={styles.sheetCancelText}>Cancel</Text>
          </TouchableOpacity>
        </Pressable>
      </Pressable>
    </Modal>
  );
};

// Round ✕ button pinned to the top-right corner of a card
const RemoveBtn = ({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
}) => (
  <TouchableOpacity
    style={[styles.cardRemoveBtn, disabled && { opacity: 0.4 }]}
    onPress={onPress}
    disabled={disabled}
    accessibilityRole="button"
    accessibilityLabel={label}
    hitSlop={8}
  >
    <Text style={styles.cardRemoveText}>✕</Text>
  </TouchableOpacity>
);

// "Photos (3)          Remove all"
const SectionHeader = ({
  title,
  count,
  onRemoveAll,
  onArrange,
  disabled,
}: {
  title: string;
  count: number;
  onRemoveAll: () => void;
  onArrange?: () => void;
  disabled?: boolean;
}) => (
  <View style={styles.sectionHeader}>
    <Text style={styles.sectionTitle}>
      {title} ({count})
    </Text>
    {count > 1 && (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        {onArrange && (
          <TouchableOpacity
            onPress={onArrange}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel={`Arrange ${title.toLowerCase()}`}
            style={{ marginRight: 16 }}
          >
            <Text style={[styles.sectionArrange, disabled && { opacity: 0.4 }]}>
              Arrange
            </Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          onPress={onRemoveAll}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={`Remove all ${title.toLowerCase()}`}
        >
          <Text style={[styles.sectionRemoveAll, disabled && { opacity: 0.4 }]}>
            Remove all
          </Text>
        </TouchableOpacity>
      </View>
    )}
  </View>
);

const Tab = ({ icon, label, active, onPress }: any) => (
  <TouchableOpacity
    style={[styles.tab, active && styles.activeTab]}
    onPress={onPress}
  >
    <Text style={{ fontSize: 18 }}>{icon}</Text>
    <Text style={[styles.tabLabel, active && { color: "#007bff" }]}>
      {label}
    </Text>
  </TouchableOpacity>
);

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#fff" },
  header: {
    paddingTop: 50,
    paddingBottom: 15,
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
    alignItems: "center",
  },
  headerText: { fontSize: 16, fontWeight: "bold" },
  footer: {
    flexDirection: "row",
    height: 70,
    borderTopWidth: 1,
    borderTopColor: "#eee",
    backgroundColor: "#f9f9f9",
  },
  tab: { flex: 1, alignItems: "center", justifyContent: "center" },
  activeTab: {
    backgroundColor: "#fff",
    borderTopWidth: 2,
    borderTopColor: "#007bff",
  },
  tabLabel: { fontSize: 10, color: "#666", marginTop: 2 },
  content: { flex: 1, padding: 15 },
  postHeader: {
    marginBottom: 20,
    paddingBottom: 15,
    borderBottomWidth: 1,
    borderBottomColor: "#ddd",
  },
  titleInput: {
    fontSize: 16,
    fontWeight: "bold",
    padding: 10,
    backgroundColor: "#f9f9f9",
    borderRadius: 8,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: "#ddd",
  },
  descriptionInput: {
    fontSize: 14,
    padding: 10,
    backgroundColor: "#f9f9f9",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#ddd",
    minHeight: 60,
  },
  mediaCard: {
    marginBottom: 15,
    borderRadius: 10,
    backgroundColor: "#f0f0f0",
    overflow: "hidden",
  },
  preview: { width: "100%", height: 200 },
  input: {
    padding: 12,
    backgroundColor: "#fff",
    borderBottomWidth: 1,
    borderBottomColor: "#ddd",
  },
  label: { fontWeight: "bold", marginTop: 15, marginBottom: 5, color: "#444" },
  btnRed: {
    backgroundColor: "#ff4757",
    padding: 15,
    borderRadius: 10,
    alignItems: "center",
    marginVertical: 10,
  },
  btnOrange: {
    backgroundColor: "#ff9500",
    padding: 15,
    borderRadius: 10,
    alignItems: "center",
    marginVertical: 10,
  },
  btnBlue: {
    backgroundColor: "#007bff",
    padding: 15,
    borderRadius: 10,
    alignItems: "center",
    marginBottom: 30,
  },
  btnGreen: {
    backgroundColor: "#28a745",
    padding: 15,
    borderRadius: 10,
    alignItems: "center",
    marginVertical: 10,
  },
  btnText: { color: "#fff", fontWeight: "bold", fontSize: 16 },
  row: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 20,
  },
  helpText: { fontSize: 12, color: "#888", marginTop: 5 },
  profileRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 5,
    borderBottomWidth: 0,
  },
  compactLabel: {
    width: 100,
    fontWeight: "bold",
    color: "#444",
    fontSize: 14,
  },
  compactInput: {
    flex: 1,
    backgroundColor: "#f9f9f9",
    borderRadius: 5,
    padding: 8,
    borderWidth: 1,
    borderColor: "#eee",
    fontSize: 14,
  },
  documentPreview: {
    flexDirection: "row",
    alignItems: "center",
    padding: 15,
    paddingRight: 50, // room for the ✕ button
    backgroundColor: "#fff9e6",
    borderRadius: 5,
  },
  documentIcon: {
    fontSize: 24,
    marginRight: 10,
  },
  documentFileName: {
    flex: 1,
    fontSize: 13,
    fontWeight: "500",
    color: "#333",
  },
  cardRemoveBtn: {
    position: "absolute",
    top: 8,
    right: 8,
    width: 30,
    height: 30,
    borderRadius: 15,
    backgroundColor: "rgba(0,0,0,0.6)",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1,
  },
  cardRemoveText: { color: "#fff", fontWeight: "bold", fontSize: 15 },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: 5,
    marginBottom: 8,
  },
  sectionTitle: { fontWeight: "bold", fontSize: 14, color: "#444" },
  sectionRemoveAll: { color: "#ff4757", fontWeight: "600", fontSize: 13 },
  sectionArrange: { color: "#007bff", fontWeight: "600", fontSize: 13 },
  sectionHint: { fontSize: 12, color: "#888", marginTop: -4, marginBottom: 10 },
  arrangeRow: {
    height: ARRANGE_ROW_H,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#fff",
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
    paddingHorizontal: 6,
  },
  arrangeRowFocused: { backgroundColor: "#eef4ff" },
  arrangeRowDragging: {
    zIndex: 10,
    elevation: 8,
    backgroundColor: "#fff",
    borderRadius: 8,
    borderBottomWidth: 0,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 },
  },
  arrangeIndex: { width: 22, color: "#999", fontSize: 12, textAlign: "center" },
  arrangeThumb: {
    width: 56,
    height: 56,
    borderRadius: 6,
    backgroundColor: "#222",
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  arrangeThumbImg: { width: "100%", height: "100%" },
  arrangeThumbPlain: { backgroundColor: "#eef4ff" },
  arrangeThumbBadge: {
    position: "absolute",
    right: 3,
    bottom: 3,
    backgroundColor: "rgba(0,0,0,0.6)",
    borderRadius: 3,
    paddingHorizontal: 3,
  },
  arrangeThumbBadgeText: { color: "#fff", fontSize: 9 },
  arrangeKind: { fontSize: 11, color: "#888" },
  arrangeLabel: { fontSize: 14, color: "#333", marginTop: 2 },
  arrangeArrow: {
    width: 36,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  arrangeArrowText: { fontSize: 16, color: "#007bff" },
  arrangeArrowDisabled: { color: "#ccc" },
  arrangeHandle: {
    width: 44,
    height: ARRANGE_ROW_H,
    alignItems: "center",
    justifyContent: "center",
  },
  arrangeHandleText: { fontSize: 26, color: "#999" },
  videoPreview: {
    height: 120,
    backgroundColor: "#222",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 50,
  },
  videoIcon: { fontSize: 36 },
  videoName: { color: "#fff", marginTop: 6, fontSize: 13 },
  videoDuration: { color: "#bbb", marginTop: 2, fontSize: 12 },
  videoPlayBadge: {
    position: "absolute",
    top: "50%",
    left: "50%",
    width: 56,
    height: 56,
    marginTop: -28,
    marginLeft: -28,
    borderRadius: 28,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
  },
  videoPlayIcon: { color: "#fff", fontSize: 24, marginLeft: 4 },
  videoDurationBadge: {
    position: "absolute",
    right: 8,
    bottom: 8,
    backgroundColor: "rgba(0,0,0,0.7)",
    borderRadius: 4,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  videoDurationBadgeText: { color: "#fff", fontSize: 12, fontWeight: "600" },
  removeBtnText: {
    color: "#fff",
    fontWeight: "bold",
    fontSize: 14,
  },
  iconBar: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 10,
    marginBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#eee",
  },
  iconBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 6,
  },
  iconBtnDisabled: {
    opacity: 0.35,
  },
  iconGlyph: {
    fontSize: 24,
  },
  iconLabel: {
    fontSize: 10,
    color: "#666",
    marginTop: 4,
    textAlign: "center",
  },
  textCard: {
    marginBottom: 15,
    backgroundColor: "#eef4ff",
    borderRadius: 10,
    borderLeftWidth: 4,
    borderLeftColor: "#007bff",
  },
  textCardBody: { padding: 12, paddingRight: 48 },
  textCardText: { fontSize: 15, lineHeight: 21, color: "#222" },
  textCardEdit: { fontSize: 11, color: "#007bff", marginTop: 6 },
  sheetBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.4)",
    justifyContent: "flex-end",
  },
  sheet: {
    backgroundColor: "#fff",
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    padding: 16,
    paddingBottom: 30,
  },
  sheetTitle: { fontSize: 15, fontWeight: "bold", color: "#444", marginBottom: 8 },
  sheetBtn: { paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: "#eee" },
  sheetBtnText: { fontSize: 16, color: "#ff4757" },
  sheetCancel: { paddingVertical: 14, marginTop: 6, alignItems: "center" },
  sheetCancelText: { fontSize: 16, color: "#007bff", fontWeight: "600" },
  articleHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 10,
  },
  articleHeaderTitle: {
    fontSize: 18,
    fontWeight: "bold",
    color: "#333",
  },
  articleDoneBtn: {
    backgroundColor: "#007bff",
    paddingVertical: 8,
    paddingHorizontal: 18,
    borderRadius: 8,
  },
  articleDeleteBtn: {
    paddingVertical: 8,
    paddingHorizontal: 14,
    marginRight: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#ff4757",
  },
  articleDeleteText: { color: "#ff4757", fontWeight: "bold", fontSize: 15 },
});
