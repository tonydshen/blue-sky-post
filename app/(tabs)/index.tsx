import AsyncStorage from "@react-native-async-storage/async-storage";
import * as DocumentPicker from "expo-document-picker";
import * as ImagePicker from "expo-image-picker";
import * as VideoThumbnails from "expo-video-thumbnails";
import RichTextEditor from "@/components/RichTextEditor";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Image,
  KeyboardAvoidingView,
  Linking,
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

// --- Types ---
interface PostMedia {
  id: string;
  uri: string;
  type: "image" | "video";
  caption: string;
  name: string;
  duration?: number | null; // video length in milliseconds
}

interface DocumentItem {
  id: string;
  uri: string;
  caption: string;
  name: string;
  mimeType?: string;
}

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

interface ArticleItem {
  id: string;
  title: string;
  html: string; // formatted body from the editor
  text: string; // plain-text version, for previews and empty checks
}

const isArticleEmpty = (a: ArticleItem) => !a.title.trim() && !a.text.trim();

const articleDisplayTitle = (a: ArticleItem) =>
  a.title.trim() || a.text.trim().split("\n")[0].slice(0, 40) || "Untitled article";

// Wrap each line of old plain-text articles in a paragraph
const plainTextToHtml = (text: string) =>
  text
    .split("\n")
    .map((line) => {
      const esc = line
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      return `<p>${esc || "<br>"}</p>`;
    })
    .join("");

interface LinkItem {
  url: string;
  caption: string;
}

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
  const [mediaList, setMediaList] = useState<PostMedia[]>([]);
  const [documentList, setDocumentList] = useState<DocumentItem[]>([]);
  const [linkList, setLinkList] = useState<LinkItem[]>([]);
  const [articles, setArticles] = useState<ArticleItem[]>([]);
  const [editingArticleId, setEditingArticleId] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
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
      if (savedProfile) setProfile(JSON.parse(savedProfile));
      if (savedSettings) setLocationEnabled(JSON.parse(savedSettings));
      if (savedDraft) {
        const d = JSON.parse(savedDraft);
        setPostTitle(d.postTitle || "");
        setPostDescription(d.postDescription || "");
        // Drafts saved by older versions have no ids; add them.
        setMediaList((d.mediaList || []).map(withId));
        setDocumentList((d.documentList || []).map(withId));
        setLinkList(d.linkList || []);
        if (Array.isArray(d.articles)) {
          setArticles(d.articles.map(withId));
        } else if (typeof d.article === "string" && d.article.trim() !== "") {
          // Older drafts held one plain-text article; convert it.
          setArticles([
            { id: makeId(), title: "", html: plainTextToHtml(d.article), text: d.article.trim() },
          ]);
        }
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
      mediaList,
      documentList,
      linkList,
      articles,
    };
    AsyncStorage.setItem("@post_draft", JSON.stringify(draft));
  }, [
    loaded,
    postTitle,
    postDescription,
    mediaList,
    documentList,
    linkList,
    articles,
  ]);

  // Shows the post-creation congratulations alert once, then clears the flag
  const maybeShowCongrats = async () => {
    const flag = await AsyncStorage.getItem("@show_congrats");
    if (flag === "1") {
      await AsyncStorage.removeItem("@show_congrats");
      Alert.alert(
        "Thank You!",
        "You have successfully created your post. Congrats. Your post will stay on our server for 24 hours.\n\n" +
          "We will email you before your post is removed. You may simply respond to our email to keep it longer with us if you want to.\n\n" +
          "Thank you for using Blue Sky Post.",
      );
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
        const type = asset.type === "video" ? "video" : "image";
        return {
          id: makeId(),
          uri: asset.uri,
          type,
          caption: "",
          name:
            asset.fileName ||
            asset.uri.split("/").pop() ||
            (type === "video" ? "upload.mp4" : "upload.jpg"),
          duration: asset.duration,
        };
      });
      setMediaList((prev) => [...prev, ...newItems]);
    }
  };

  // Photo icon: show only photos
  const pickPhotos = () => pickMediaByType("images");
  // Video icon: show only videos
  const pickVideos = () => pickMediaByType("videos");

  // --- Articles ---
  // Article icon: start a new article and open the editor
  const newArticle = () => {
    const item: ArticleItem = { id: makeId(), title: "", html: "", text: "" };
    setArticles((prev) => [...prev, item]);
    setEditingArticleId(item.id);
    setCurrentTab("Article");
  };

  const editArticle = (id: string) => {
    if (uploading) return;
    setEditingArticleId(id);
    setCurrentTab("Article");
  };

  const updateArticle = (id: string, patch: Partial<ArticleItem>) =>
    setArticles((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));

  // Leaving the editor discards an article that is still completely empty
  const closeArticle = () => {
    setArticles((prev) => prev.filter((a) => a.id !== editingArticleId || !isArticleEmpty(a)));
    setEditingArticleId(null);
    setCurrentTab("Home");
  };

  // Deleting written work can't be undone, so always confirm
  const removeArticle = (id: string, after?: () => void) => {
    const a = articles.find((x) => x.id === id);
    if (!a) return;
    if (isArticleEmpty(a)) {
      setArticles((prev) => prev.filter((x) => x.id !== id));
      after?.();
      return;
    }
    Alert.alert(
      "Delete article?",
      `"${articleDisplayTitle(a)}" will be deleted. This can't be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: () => {
            setArticles((prev) => prev.filter((x) => x.id !== id));
            after?.();
          },
        },
      ],
    );
  };

  const removeAllArticles = () =>
    Alert.alert(
      "Delete all articles?",
      `All ${articles.length} articles will be deleted. This can't be undone.`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Delete All", style: "destructive", onPress: () => setArticles([]) },
      ],
    );

  const updateMediaCaption = (id: string, caption: string) =>
    setMediaList((prev) =>
      prev.map((m) => (m.id === id ? { ...m, caption } : m)),
    );

  // Remove one photo or video the user changed their mind about
  const removeMedia = (id: string) =>
    setMediaList((prev) => prev.filter((m) => m.id !== id));

  // Remove every photo and/or every video after confirming.
  // (Android alerts allow at most 3 buttons, so with both kinds present the
  // user picks photos or videos.)
  const removeAllMedia = () => {
    const hasPhotos = mediaList.some((m) => m.type === "image");
    const hasVideos = mediaList.some((m) => m.type === "video");
    const removeType = (type: PostMedia["type"]) => () =>
      setMediaList((prev) => prev.filter((m) => m.type !== type));

    if (hasPhotos && hasVideos) {
      Alert.alert("Remove all?", "Choose what to remove from this post.", [
        { text: "Cancel", style: "cancel" },
        { text: "All photos", style: "destructive", onPress: removeType("image") },
        { text: "All videos", style: "destructive", onPress: removeType("video") },
      ]);
    } else {
      const what = hasVideos ? "videos" : "photos";
      Alert.alert(`Remove all ${what}?`, `All selected ${what} will be removed from this post.`, [
        { text: "Cancel", style: "cancel" },
        { text: "Remove All", style: "destructive", onPress: () => setMediaList([]) },
      ]);
    }
  };

  // Move a photo/video from one position to another (upload order follows)
  const moveMedia = (from: number, to: number) =>
    setMediaList((prev) => {
      if (to < 0 || to >= prev.length || from === to) return prev;
      const next = [...prev];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item);
      return next;
    });

  // Long-press a photo/video (or tap "Arrange") to open the arrange screen
  const [arrangeFocusId, setArrangeFocusId] = useState<string | null>(null);
  const openArrange = (id?: string) => {
    if (uploading) return;
    setArrangeFocusId(id ?? null);
    setCurrentTab("Arrange");
  };

  const updateDocumentCaption = (id: string, caption: string) =>
    setDocumentList((prev) =>
      prev.map((d) => (d.id === id ? { ...d, caption } : d)),
    );

  const removeDocument = (id: string) =>
    setDocumentList((prev) => prev.filter((d) => d.id !== id));

  const removeAllDocuments = () =>
    Alert.alert(
      "Remove all documents?",
      "All selected documents will be removed from this post.",
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Remove All",
          style: "destructive",
          onPress: () => setDocumentList([]),
        },
      ],
    );

  // --- Link Functions ---
  const addLink = () => {
    setLinkList([...linkList, { url: "", caption: "" }]);
  };

  const updateLink = (index: number, field: keyof LinkItem, value: string) => {
    const updated = [...linkList];
    updated[index][field] = value;
    setLinkList(updated);
  };

  const removeLink = (index: number) => {
    const updated = [...linkList];
    updated.splice(index, 1);
    setLinkList(updated);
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
            uri: asset.uri,
            caption: "",
            name,
            mimeType: asset.mimeType || "application/octet-stream",
          });
        } else {
          rejected.push(name);
        }
      }

      if (accepted.length) setDocumentList((prev) => [...prev, ...accepted]);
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

    const validLinks = linkList.filter((l) => l.url.trim() !== "");
    const validArticles = articles.filter((a) => !isArticleEmpty(a));
    if (
      mediaList.length === 0 &&
      documentList.length === 0 &&
      validLinks.length === 0 &&
      validArticles.length === 0
    )
      return;
    setUploading(true);

    try {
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

      mediaList.forEach((item, index) => {
        const file = {
          uri: item.uri,
          type: item.type === "video" ? "video/mp4" : "image/jpeg",
          name: item.name,
        } as any;
        formData.append(`file_${index}`, file);
        formData.append(`caption_${index}`, item.caption);
      });

      // Append documents with captions
      documentList.forEach((doc, index) => {
        const file = {
          uri: doc.uri,
          type: doc.mimeType || "application/octet-stream",
          name: doc.name,
        } as any;
        formData.append(`document_${index}`, file);
        formData.append(`document_caption_${index}`, doc.caption);
      });

      // Append links (URL + description) as plain POST fields
      validLinks.forEach((link, index) => {
        formData.append(`link_url_${index}`, link.url.trim());
        formData.append(`link_caption_${index}`, link.caption);
      });

      // Append each article: title + formatted HTML (server sanitizes it)
      validArticles.forEach((a, index) => {
        formData.append(`article_title_${index}`, a.title.trim());
        formData.append(`article_html_${index}`, a.html);
      });

      const result = await postFormData(
        "https://datacommlab.com/scripts/test3.php",
        formData,
      );
      if (result.ok) {
        // Mark that a post was created so we congratulate the user on return.
        // The user's content is intentionally retained (not cleared).
        await AsyncStorage.setItem("@show_congrats", "1");
        // SUCCESS ALERT WITH ACTION BUTTON
        Alert.alert("Post Live!", "Your post is ready to view.", [
          { text: "View Post", onPress: () => Linking.openURL(result.url) },
          { text: "Done", style: "cancel" },
        ]);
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

      {/* Toolbar: row of six icons */}
      <View style={styles.iconBar}>
        <IconBtn icon="📷" label="Photo" onPress={pickPhotos} />
        <IconBtn icon="🎬" label="Video" onPress={pickVideos} />
        <IconBtn icon="📄" label="Document" onPress={pickDocuments} />
        <IconBtn icon="🔗" label="Links" onPress={addLink} />
        <IconBtn icon="📝" label="Article" onPress={newArticle} disabled={uploading} />
        <IconBtn
          icon="⬆️"
          label="Upload"
          onPress={uploadToDCL}
          loading={uploading}
          disabled={uploading}
        />
      </View>

      {/* Articles Section: tap to edit, ✕ to delete */}
      {articles.length > 0 && (
        <SectionHeader
          title="Articles"
          count={articles.length}
          onRemoveAll={removeAllArticles}
          disabled={uploading}
        />
      )}
      {articles.map((a) => (
        <View key={a.id} style={styles.articlePreview}>
          <TouchableOpacity
            style={styles.articlePreviewBody}
            onPress={() => editArticle(a.id)}
            disabled={uploading}
            accessibilityRole="button"
            accessibilityLabel={`Edit article ${articleDisplayTitle(a)}`}
          >
            <Text style={styles.articlePreviewIcon}>📝</Text>
            <View style={{ flex: 1 }}>
              <Text
                style={[styles.articlePreviewText, !a.title.trim() && { color: "#888" }]}
                numberOfLines={1}
              >
                {a.title.trim() || "Untitled article"}
              </Text>
              {!!a.text && (
                <Text style={styles.articleExcerpt} numberOfLines={2}>
                  {a.text.replace(/\s+/g, " ")}
                </Text>
              )}
            </View>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.articleRemoveBtn}
            onPress={() => removeArticle(a.id)}
            disabled={uploading}
            accessibilityRole="button"
            accessibilityLabel={`Delete article ${articleDisplayTitle(a)}`}
            hitSlop={8}
          >
            <Text style={[styles.articleRemoveText, uploading && { opacity: 0.4 }]}>✕</Text>
          </TouchableOpacity>
        </View>
      ))}

      {/* Photos & Videos Section (in upload order; hold one to rearrange) */}
      {mediaList.length > 0 && (
        <SectionHeader
          title="Photos & Videos"
          count={mediaList.length}
          onRemoveAll={removeAllMedia}
          onArrange={() => openArrange()}
          disabled={uploading}
        />
      )}
      {mediaList.length > 1 && (
        <Text style={styles.sectionHint}>
          Hold a photo or video to change its position.
        </Text>
      )}
      {mediaList.map((item) => (
        <View key={item.id} style={styles.mediaCard}>
          <Pressable
            onLongPress={() => openArrange(item.id)}
            delayLongPress={500}
            disabled={mediaList.length < 2}
            accessibilityHint="Hold to rearrange photos and videos"
          >
            {item.type === "video" ? (
              <VideoThumbnail video={item} />
            ) : (
              <Image source={{ uri: item.uri }} style={styles.preview} />
            )}
          </Pressable>
          <RemoveBtn
            label={`Remove ${item.type === "video" ? "video" : "photo"} ${item.name}`}
            onPress={() => removeMedia(item.id)}
            disabled={uploading}
          />
          <TextInput
            style={styles.input}
            placeholder="Add caption..."
            value={item.caption}
            onChangeText={(t) => updateMediaCaption(item.id, t)}
          />
        </View>
      ))}

      {/* Documents Section */}
      {documentList.length > 0 && (
        <SectionHeader
          title="Documents"
          count={documentList.length}
          onRemoveAll={removeAllDocuments}
          disabled={uploading}
        />
      )}
      {documentList.map((doc) => (
        <View key={doc.id} style={styles.mediaCard}>
          <View style={styles.documentPreview}>
            <Text style={styles.documentIcon}>📄</Text>
            <Text style={styles.documentFileName} numberOfLines={1}>
              {doc.name}
            </Text>
          </View>
          <RemoveBtn
            label={`Remove document ${doc.name}`}
            onPress={() => removeDocument(doc.id)}
            disabled={uploading}
          />
          <TextInput
            style={styles.input}
            placeholder="Add document name, title, author, or description (optional)..."
            value={doc.caption}
            onChangeText={(t) => updateDocumentCaption(doc.id, t)}
          />
        </View>
      ))}

      {/* Links Section */}
      {linkList.length > 0 && (
        <View style={styles.linkTable}>
          <View style={styles.linkHeaderRow}>
            <Text style={[styles.linkHeaderCell, { flex: 1 }]}>URL</Text>
            <Text style={[styles.linkHeaderCell, { flex: 1 }]}>Description</Text>
            <View style={styles.linkRemoveSpacer} />
          </View>
          {linkList.map((link, index) => (
            <View key={index} style={styles.linkRow}>
              <TextInput
                style={styles.linkCell}
                placeholder="https://..."
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                value={link.url}
                onChangeText={(t) => updateLink(index, "url", t)}
              />
              <TextInput
                style={styles.linkCell}
                placeholder="Description"
                value={link.caption}
                onChangeText={(t) => updateLink(index, "caption", t)}
              />
              <TouchableOpacity
                style={styles.linkRemoveBtn}
                onPress={() => removeLink(index)}
              >
                <Text style={styles.removeBtnText}>✕</Text>
              </TouchableOpacity>
            </View>
          ))}
        </View>
      )}
    </ScrollView>
  );

  // Article editor: title + formatted body
  const renderArticle = () => {
    const a = articles.find((x) => x.id === editingArticleId);
    if (!a) return null;
    return (
      <View style={styles.content}>
        <View style={styles.articleHeader}>
          <Text style={styles.articleHeaderTitle}>Write Article</Text>
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <TouchableOpacity
              style={styles.articleDeleteBtn}
              onPress={() => removeArticle(a.id, closeArticle)}
              accessibilityRole="button"
              accessibilityLabel="Delete this article"
            >
              <Text style={styles.articleDeleteText}>Delete</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.articleDoneBtn} onPress={closeArticle}>
              <Text style={styles.btnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
        <TextInput
          style={styles.articleTitleInput}
          placeholder="Article title"
          value={a.title}
          onChangeText={(t) => updateArticle(a.id, { title: t })}
          maxLength={150}
          returnKeyType="next"
        />
        <RichTextEditor
          key={a.id}
          initialHtml={a.html}
          onChange={(html, text) => updateArticle(a.id, { html, text })}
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
      {currentTab === "Article" && renderArticle()}
      {currentTab === "Arrange" && (
        <ArrangeMedia
          items={mediaList}
          focusId={arrangeFocusId}
          onMove={moveMedia}
          onDone={() => setCurrentTab("Home")}
        />
      )}
      {currentTab === "Profile" && renderProfile()}
      {currentTab === "Settings" && renderSettings()}
      {currentTab === "Postcards" && (
        <View style={styles.content}>
          <Text>My Postcards (Placeholder)</Text>
        </View>
      )}
      {currentTab === "Accounts" && (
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
          icon="📜"
          label="Cards"
          active={currentTab === "Postcards"}
          onPress={() => setCurrentTab("Postcards")}
        />
        <Tab
          icon="👤"
          label="Profile"
          active={currentTab === "Profile"}
          onPress={() => setCurrentTab("Profile")}
        />
        <Tab
          icon="🔑"
          label="Accounts"
          active={currentTab === "Accounts"}
          onPress={() => setCurrentTab("Accounts")}
        />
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
const IconBtn = ({ icon, label, onPress, loading, disabled }: any) => (
  <TouchableOpacity
    style={styles.iconBtn}
    onPress={onPress}
    disabled={disabled}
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
const MediaThumbSmall = ({ item }: { item: PostMedia }) => {
  const isVideo = item.type === "video";
  // Hooks can't be conditional, so only videos pass a real uri.
  const { thumbUri } = useVideoThumbnail(isVideo ? item.uri : "");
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
  item: PostMedia;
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

  const kind = item.type === "video" ? "Video" : "Photo";
  const label = item.caption.trim() || item.name;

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
      <MediaThumbSmall item={item} />
      <View style={{ flex: 1, marginLeft: 10 }}>
        <Text style={styles.arrangeKind}>
          {kind}
          {item.type === "video" && item.duration ? ` · ${formatDuration(item.duration)}` : ""}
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

const ArrangeMedia = ({
  items,
  focusId,
  onMove,
  onDone,
}: {
  items: PostMedia[];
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
        <Text style={styles.articleHeaderTitle}>Arrange Photos & Videos</Text>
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
  linkTable: {
    borderWidth: 1,
    borderColor: "#ddd",
    borderRadius: 8,
    overflow: "hidden",
    marginBottom: 10,
  },
  linkHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#eafaef",
    paddingVertical: 8,
    paddingHorizontal: 8,
  },
  linkHeaderCell: {
    fontWeight: "bold",
    color: "#218838",
    fontSize: 13,
    paddingHorizontal: 4,
  },
  linkRow: {
    flexDirection: "row",
    alignItems: "center",
    borderTopWidth: 1,
    borderTopColor: "#eee",
    paddingVertical: 6,
    paddingHorizontal: 8,
  },
  linkCell: {
    flex: 1,
    backgroundColor: "#f9f9f9",
    borderRadius: 5,
    padding: 8,
    borderWidth: 1,
    borderColor: "#eee",
    fontSize: 13,
    marginHorizontal: 4,
  },
  linkRemoveBtn: {
    width: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  linkRemoveSpacer: {
    width: 30,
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
  iconGlyph: {
    fontSize: 24,
  },
  iconLabel: {
    fontSize: 10,
    color: "#666",
    marginTop: 4,
  },
  articlePreview: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "#eef4ff",
    borderRadius: 8,
    padding: 12,
    marginBottom: 15,
    borderLeftWidth: 4,
    borderLeftColor: "#007bff",
  },
  articlePreviewIcon: {
    fontSize: 18,
    marginRight: 8,
  },
  articlePreviewText: {
    flex: 1,
    fontSize: 14,
    fontWeight: "500",
    color: "#333",
  },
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
  articleTitleInput: {
    fontSize: 18,
    fontWeight: "bold",
    padding: 10,
    backgroundColor: "#f9f9f9",
    borderRadius: 8,
    borderWidth: 1,
    borderColor: "#ddd",
    marginBottom: 10,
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
  articlePreviewBody: { flex: 1, flexDirection: "row", alignItems: "center" },
  articleExcerpt: { fontSize: 12, color: "#666", marginTop: 2 },
  articleRemoveBtn: {
    width: 30,
    height: 30,
    borderRadius: 15,
    marginLeft: 8,
    backgroundColor: "rgba(0,0,0,0.08)",
    alignItems: "center",
    justifyContent: "center",
  },
  articleRemoveText: { color: "#555", fontWeight: "bold", fontSize: 15 },
});
