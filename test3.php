<?php
// test3.php - Blue Sky Post Receiver & BSWP Automation Pipeline
// Created: 05/06/2026
// Updated: 05/25/2026 - Integrated Multi-language Translation Engine & Configuration Replacements
// Updated: 05/25/2026 - extract_media_components and create_bswp_script functions revised
// Updated: 11/28/2026 - Registered users only (bluesky.customers); one upload
//                       directory per user (First_Last_ID); a post whose title
//                       matches one of the user's existing posts updates it

ini_set('display_errors', 0); // Keep clean JSON outputs for the mobile app
error_reporting(E_ALL);
// Post dates in Houston time (PHP on the server defaults to UTC)
date_default_timezone_set('America/Chicago');

// 1. CONFIGURATION
$baseDir = "/var/www/html/tmp/php/uploads/";
$baseUrl = "https://datacommlab.com/tmp/php/uploads/";
$adminEmail = "support@datacommlab.com";

$docRoot = !empty($_SERVER['DOCUMENT_ROOT']) ? $_SERVER['DOCUMENT_ROOT'] : '/var/www/html';
$templatePath = $docRoot . "/booths/scripts/template2.php";

$appCode = 1001; // Blue Sky Post's app code in bluesky.customers
$dbConfigPath = $docRoot . "/includes/bluesky_db.php"; // not in git: holds the DB password
$registerUrl = "https://datacommlab.com/scripts/bsp-register.php";

// 2. CAPTURE INCOMING DATA
$action          = $_POST['action'] ?? 'upload';
$postTitle       = trim($_POST['post_title'] ?? '');
if ($postTitle === '') { $postTitle = 'Default Blue Sky Post'; }
$postDescription = $_POST['post_description'] ?? '';
$fname   = $_POST['fname']   ?? 'Guest';
$lname   = $_POST['lname']   ?? 'User';
$email   = $_POST['email']   ?? '';
$phone   = $_POST['phone']   ?? '';
$weixin  = $_POST['weixin']  ?? '';
$address = $_POST['address'] ?? '';
$locPerm = $_POST['use_location'] ?? '0';
$article = $_POST['article'] ?? ''; // legacy: single plain-text article (old app versions)

$locationText = ($locPerm === '1') ? "Houston, TX" : "my phone";
$currentDate = date("F j, Y, g:i a");

// 2.5 LOOK UP THE USER
// Only registered users can post. The user is found by the email in their
// app profile; anyone else gets a link to the registration page.
// action=check_user only answers "is this user registered?" so the app can
// ask before sending any files.
try {
    $customer = find_customer(bluesky_pdo($dbConfigPath), $email, $appCode);
} catch (Throwable $e) {
    error_log("test3.php: customer lookup failed: " . $e->getMessage());
    respond_json(['ok' => false, 'error' => "We couldn't check your registration right now. Please try again later."]);
}
$registerLink = $registerUrl . '?' . http_build_query([
    'fname' => $fname, 'lname' => $lname, 'email' => $email, 'phone' => $phone,
]);
if ($action === 'check_user') {
    respond_json(['ok' => true, 'registered' => (bool)$customer, 'register_url' => $registerLink]);
}
if (!$customer) {
    respond_json([
        'ok' => false,
        'registered' => false,
        'register_url' => $registerLink,
        'error' => "Please register before posting. No Blue Sky Post account uses the email " .
                   "\"$email\". Register at: $registerLink",
    ]);
}
// Posts show the registered name
$fname = $customer['first_name'];
$lname = $customer['last_name'];

// Derived from the title: names the post's folder and its files (step 5)
$slug = strtolower($postTitle);
$slug = preg_replace("/[^a-z0-9]+/", "-", $slug);
$slug = trim($slug, "-");
if (empty($slug)) { $slug = "default-blue-sky-post"; }

// 3. FIND OR CREATE THE POST'S DIRECTORY
// Each user has one directory, First_Last_ID (from their customer record).
// Each post is a folder inside it. If the title matches one of the user's
// posts, that post is updated in place (its URL stays the same); otherwise a
// new folder is created.
$userFolder = user_dir_name($customer);
$userDirFs = $baseDir . $userFolder . "/";
if (!is_dir($userDirFs)) {
    mkdir($userDirFs, 0755, true);
}
// One upload per user at a time, so two uploads can't claim the same folder
$userLock = fopen($userDirFs . ".lock", "c");
if ($userLock) { flock($userLock, LOCK_EX); }

$existingPost = find_post_by_title($userDirFs, $postTitle); // ['folder' => ..., 'created' => ...] or null
$isUpdate = $existingPost !== null;
$postFolder = $isUpdate ? $existingPost['folder'] : new_post_folder($userDirFs, $slug);

$folderName = $userFolder . "/" . $postFolder;  // e.g. Tony_Shen_1/my-post
$finalDirFs = $baseDir . $folderName;           // where the post is published
$NEW_PATH = "/tmp/php/uploads/" . $folderName;  // Apache path

// Build the post in a staging folder, then swap it into place (step 8.5):
// an update replaces the whole post, and a failed upload leaves the
// published post untouched.
$targetDirFs = $userDirFs . ".staging-" . bin2hex(random_bytes(6)) . "/"; // Filesystem path
mkdir($targetDirFs, 0755, true);
register_shutdown_function(function () use ($targetDirFs) {
    if (is_dir($targetDirFs)) { remove_dir($targetDirFs); } // only if never published
});

// 4. PROCESS UPLOADS
$uploadedFiles = [];
$uploadedDocuments = [];

foreach ($_FILES as $key => $file) {
    if ($file['error'] === UPLOAD_ERR_OK) {
        $safeName = preg_replace("/[^a-zA-Z0-9\._-]/", "_", $file['name']);
        $dest = $targetDirFs . $safeName;
        if (move_uploaded_file($file['tmp_name'], $dest)) {
            if (strpos($key, 'document_') === 0) {
                // Handle document uploads
                $index = str_replace('document_', '', $key);
                $docCaption = $_POST['document_caption_' . $index] ?? '';
                
                // If no caption provided, auto-generate from post title
                if (empty($docCaption)) {
                    $slug = strtolower(trim($postTitle));
                    $slug = preg_replace("/[^a-z0-9]+/", "-", $slug);
                    $slug = trim($slug, "-");
                    if (empty($slug)) { $slug = "document"; }
                    $docCount = count($uploadedDocuments) + 1;
                    $docCaption = $slug . " doc " . $docCount;
                }
                
                $uploadedDocuments[] = [
                    'name' => $safeName,
                    'title' => $docCaption,
                    'originalName' => $file['name'],
                    'index' => (int)$index // position key used by post_order
                ];
            } else {
                // Handle regular media (photo/video)
                $index = str_replace('file_', '', $key);
                $caption = $_POST['caption_' . $index] ?? '';
                $uploadedFiles[] = ['name' => $safeName, 'caption' => $caption, 'index' => (int)$index];
            }
        }
    }
}

// 5. DERIVE FILENAMES FROM THE TITLE'S SLUG (step 2.5)
$NEW_FILENAME = $slug . ".htm";

// Public crossover link addresses
$phpScriptUrl = $baseUrl . $folderName . "/scripts/bswp-" . $slug . ".php";
$indexHtmlUrl = $baseUrl . $folderName . "/index.html";

// 5.5 PROCESS & SAVE USER-SUBMITTED LINKS
// Links arrive as plain POST fields (link_url_N / link_caption_N) and are
// written to links/<slug>.htm (e.g. links/rpf-pds-prescription-pickup-robot-assistant.htm)
// so the BSWP template view can include them. Written here, BEFORE
// create_bswp_script(), whose guard will not overwrite an existing links file.
$uploadedLinks = [];
$linkIndex = 0;
while (isset($_POST['link_url_' . $linkIndex])) {
    $linkUrl = trim($_POST['link_url_' . $linkIndex]);
    if ($linkUrl !== '') {
        // Normalize scheme; only allow http/https
        if (!preg_match('#^https?://#i', $linkUrl)) {
            $linkUrl = 'https://' . $linkUrl;
        }
        $linkCaption = trim($_POST['link_caption_' . $linkIndex] ?? '');
        if ($linkCaption === '') { $linkCaption = $linkUrl; }
        $uploadedLinks[] = ['url' => $linkUrl, 'title' => $linkCaption];
    }
    $linkIndex++;
}

$linksDirFs = $targetDirFs . "links";
if (!is_dir($linksDirFs)) {
    mkdir($linksDirFs, 0755, true);
}

$linksHtml = "";
if (!empty($uploadedLinks)) {
    $linksHtml .= "<ul class=\"bswp-links\">\n";
    foreach ($uploadedLinks as $lnk) {
        $safeUrl   = htmlspecialchars($lnk['url'], ENT_QUOTES);
        $safeTitle = htmlspecialchars($lnk['title'], ENT_QUOTES);
        $linksHtml .= "    <li><a href=\"{$safeUrl}\" target=\"_blank\" rel=\"noopener\">{$safeTitle}</a></li>\n";
    }
    $linksHtml .= "</ul>\n";
}
file_put_contents($linksDirFs . "/" . $NEW_FILENAME, $linksHtml);

// 5.6 PROCESS & SAVE TEXT PIECES
// Text arrives as text_html_N: formatted HTML from the app's editor (bold,
// lists, alignment, links...). It is untrusted, so it is reduced to an
// allowlist of formatting tags before being published. texts/<slug>.htm holds
// all pieces as a fragment (same pattern as images/, videos/, links/) for the
// BSWP template.
$uploadedTexts = []; // keyed by N
$textIndex = 0;
while (isset($_POST['text_html_' . $textIndex])) {
    $html = sanitize_article_html($_POST['text_html_' . $textIndex]);
    if (trim(html_entity_decode(strip_tags($html), ENT_QUOTES | ENT_HTML5, 'UTF-8')) !== '') {
        $uploadedTexts[$textIndex] = ['html' => $html, 'index' => $textIndex];
    }
    $textIndex++;
}
// Earlier app builds: article_title_N / article_html_N (title becomes a heading)
$articleIndex = 0;
while (isset($_POST['article_html_' . $articleIndex]) || isset($_POST['article_title_' . $articleIndex])) {
    $artTitle = trim($_POST['article_title_' . $articleIndex] ?? '');
    $artHtml  = sanitize_article_html($_POST['article_html_' . $articleIndex] ?? '');
    if ($artTitle !== '') {
        $artHtml = '<h3>' . htmlspecialchars($artTitle, ENT_QUOTES) . '</h3>' . $artHtml;
    }
    if (trim(strip_tags($artHtml)) !== '') {
        $uploadedTexts[] = ['html' => $artHtml, 'index' => null];
    }
    $articleIndex++;
}
// Oldest app versions send one plain-text article
if (empty($uploadedTexts) && trim($article) !== '') {
    $paragraphs = preg_split("/\r\n|\r|\n/", trim($article));
    $legacyHtml = '';
    foreach ($paragraphs as $para) {
        $legacyHtml .= '<p>' . ($para === '' ? '<br>' : htmlspecialchars($para, ENT_QUOTES)) . '</p>';
    }
    $uploadedTexts[] = ['html' => $legacyHtml, 'index' => null];
}

$textsDirFs = $targetDirFs . "texts";
if (!is_dir($textsDirFs)) {
    mkdir($textsDirFs, 0755, true);
}
$textsFragment = "";
foreach ($uploadedTexts as $t) {
    $textsFragment .= "<div class=\"bswp-text\">{$t['html']}</div>\n";
}
file_put_contents($textsDirFs . "/" . $NEW_FILENAME, $textsFragment);

// 5.7 BUILD THE POST'S BLOCK ORDER
// The app sends post_order = [{"type":"media|document|text","index":N}, ...]
// in the order the user arranged. Anything not listed (or an old app that
// sends no order) falls back to: photos/videos, text, documents.
$mediaByIndex = [];
foreach ($uploadedFiles as $f) { $mediaByIndex[$f['index']] = $f; }
$docsByIndex = [];
foreach ($uploadedDocuments as $d) { $docsByIndex[$d['index']] = $d; }

$orderedBlocks = [];
$placed = ['media' => [], 'document' => [], 'text' => []];
$postOrder = json_decode($_POST['post_order'] ?? '', true);
if (is_array($postOrder)) {
    foreach ($postOrder as $entry) {
        if (!is_array($entry) || !isset($entry['type'], $entry['index']) || !is_numeric($entry['index'])) continue;
        $type = $entry['type'];
        $idx = (int)$entry['index'];
        if (isset($placed[$type][$idx])) continue; // ignore duplicates
        if ($type === 'media' && isset($mediaByIndex[$idx])) {
            $orderedBlocks[] = ['type' => 'media', 'item' => $mediaByIndex[$idx]];
        } elseif ($type === 'document' && isset($docsByIndex[$idx])) {
            $orderedBlocks[] = ['type' => 'document', 'item' => $docsByIndex[$idx]];
        } elseif ($type === 'text' && isset($uploadedTexts[$idx]) && $uploadedTexts[$idx]['index'] === $idx) {
            $orderedBlocks[] = ['type' => 'text', 'item' => $uploadedTexts[$idx]];
        } else {
            continue;
        }
        $placed[$type][$idx] = true;
    }
}
foreach ($uploadedFiles as $f) {
    if (!isset($placed['media'][$f['index']])) $orderedBlocks[] = ['type' => 'media', 'item' => $f];
}
foreach ($uploadedTexts as $k => $t) {
    if ($t['index'] === null || !isset($placed['text'][$k])) $orderedBlocks[] = ['type' => 'text', 'item' => $t];
}
foreach ($uploadedDocuments as $d) {
    if (!isset($placed['document'][$d['index']])) $orderedBlocks[] = ['type' => 'document', 'item' => $d];
}

// Photos/videos in post order (used for images/ and videos/ extraction + manifest)
$uploadedFiles = [];
foreach ($orderedBlocks as $b) {
    if ($b['type'] === 'media') $uploadedFiles[] = $b['item'];
}

// 6. BUILD DESCRIPTION HTML (For index.html standard layout)
if (!empty($postDescription)) {
    $descHtml = "<div style='background: #f0f7ff; padding: 15px; border-left: 4px solid #007bff; margin-bottom: 20px; border-radius: 5px;'>\n";
    $descHtml .= "<strong>Description:</strong><br>" . nl2br(htmlspecialchars($postDescription)) . "\n";
    $descHtml .= "</div>";
} else {
    $descHtml = "";
}

// 7. BUILD AND WRITE INDEX.HTML (With Switch Link to BSWP Script View)
$htmlContent = "
<!DOCTYPE html>
<html>
<head>
    <title>{$postTitle}</title>
    <meta charset='UTF-8'>
    <meta name='viewport' content='width=device-width, initial-scale=1'>
    <style>
        body { font-family: sans-serif; line-height: 1.6; padding: 20px; background: #f4f4f4; }
        .card { max-width: 600px; margin: auto; background: white; padding: 20px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
        h1 { color: #007bff; border-bottom: 2px solid #eee; padding-bottom: 10px; }
        h2 { color: #333; font-size: 18px; margin-top: 25px; margin-bottom: 15px; border-bottom: 1px solid #eee; padding-bottom: 8px; }
        .media-item { margin-bottom: 30px; }
        img, video { width: 100%; border-radius: 5px; }
        .caption { font-style: italic; color: #555; margin-top: 5px; background: #fff8e1; padding: 10px; border-left: 4px solid #ffc107; }
        .document-item { margin-bottom: 12px; }
        .document-link { display: inline-block; background: #28a745; color: white; padding: 10px 15px; text-decoration: none; border-radius: 5px; font-weight: bold; margin-bottom: 5px; }
        .document-link:hover { background: #218838; }
        .document-title { display: block; color: #333; font-size: 14px; margin-top: 5px; }
        .footer { font-size: 12px; color: #888; text-align: center; margin-top: 20px; }
        .switch-link { display: inline-block; background: #007bff; color: white; padding: 10px 15px; text-decoration: none; border-radius: 5px; margin-bottom: 20px; font-weight: bold; }
        .switch-link:hover { background: #0056b3; }
        .text-block { margin-bottom: 30px; font-size: 16px; color: #222; overflow-wrap: anywhere; }
        .text-block p { margin: 0 0 0.9em; }
        .text-block h3 { font-size: 20px; margin: 0.2em 0 0.5em; }
        .text-block ul, .text-block ol { padding-left: 1.5em; }
        .text-block a { color: #007bff; }
    </style>
</head>
<body>
    <div class='card'>
        <a href='{$phpScriptUrl}' class='switch-link'>Switch to Marketplace View (BSWP PHP)</a>
        <h1>{$postTitle}</h1>
        {$descHtml}
        <p><strong>Posted by:</strong> {$fname} {$lname} | <strong>From:</strong> {$locationText} | <strong>Date:</strong> {$currentDate}</p>";

// The post body: text, photos, videos and documents in the user's order
// (step 5.7). The media-item markup must stay as-is: extract_media_components()
// parses it to build images/ and videos/.
foreach ($orderedBlocks as $block) {
    $item = $block['item'];
    if ($block['type'] === 'media') {
        $ext = strtolower(pathinfo($item['name'], PATHINFO_EXTENSION));
        if (in_array($ext, ['mp4', 'mov', 'webm'])) {
            $htmlContent .= "<div class='media-item'><video controls src='{$item['name']}'></video>";
        } else {
            $htmlContent .= "<div class='media-item'><img src='{$item['name']}'>";
        }
        if ($item['caption']) {
            $htmlContent .= "<p class='caption'>{$item['caption']}</p>";
        }
        $htmlContent .= "</div>";
    } elseif ($block['type'] === 'document') {
        $htmlContent .= "<div class='document-item'>";
        $htmlContent .= "<a href='{$item['name']}' class='document-link'>Download</a>";
        $htmlContent .= "<span class='document-title'>{$item['title']}</span>";
        $htmlContent .= "</div>";
    } else {
        // Already sanitized in step 5.6
        $htmlContent .= "<div class='text-block'>{$item['html']}</div>";
    }
}

$htmlContent .= "
        <div class='footer'>Generated by Data Communications Lab - Blue Sky Post</div>
    </div>
</body>
</html>";

file_put_contents($targetDirFs . "index.html", $htmlContent);

// 7.5 BUILD MANIFEST.JSON (placed alongside index.html)
// 'texts' holds each piece's sanitized HTML; 'order' lists every block in
// the order the user arranged (type + filename, or position in 'texts').
$manifestTexts = [];
$manifestOrder = [];
foreach ($orderedBlocks as $b) {
    if ($b['type'] === 'text') {
        $manifestOrder[] = ['type' => 'text', 'text' => count($manifestTexts)];
        $manifestTexts[] = ['html' => $b['item']['html']];
    } elseif ($b['type'] === 'document') {
        $manifestOrder[] = ['type' => 'document', 'filename' => $b['item']['name']];
    } else {
        $ext = strtolower(pathinfo($b['item']['name'], PATHINFO_EXTENSION));
        $manifestOrder[] = [
            'type' => in_array($ext, ['mp4', 'mov', 'webm']) ? 'video' : 'image',
            'filename' => $b['item']['name']
        ];
    }
}
// Documents in post order too
$uploadedDocuments = [];
foreach ($orderedBlocks as $b) {
    if ($b['type'] === 'document') $uploadedDocuments[] = $b['item'];
}
// The old single plain-text 'article' entry is no longer produced
$articleManifest = null;

// Separate media into images vs videos by extension (same rule used for index.html)
$manifestImages = [];
$manifestVideos = [];
foreach ($uploadedFiles as $item) {
    $ext = strtolower(pathinfo($item['name'], PATHINFO_EXTENSION));
    if (in_array($ext, ['mp4', 'mov', 'webm'])) {
        $manifestVideos[] = ['filename' => $item['name'], 'caption' => $item['caption']];
    } else {
        $manifestImages[] = ['filename' => $item['name'], 'caption' => $item['caption']];
    }
}

$manifestDocuments = [];
foreach ($uploadedDocuments as $doc) {
    $manifestDocuments[] = ['filename' => $doc['name'], 'title' => $doc['title']];
}

$manifestLinks = [];
foreach ($uploadedLinks as $lnk) {
    $manifestLinks[] = ['URL' => $lnk['url'], 'description' => $lnk['title']];
}

$manifest = [
    'images'    => $manifestImages,
    'videos'    => $manifestVideos,
    'documents' => $manifestDocuments,
    'links'     => $manifestLinks,
    'article'   => $articleManifest,
    'texts'     => $manifestTexts,
    'order'     => $manifestOrder
];

// json_encode guarantees valid, parseable JSON for downstream scripts
file_put_contents(
    $targetDirFs . "manifest.json",
    json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
);

// 8. EXECUTE SUBSIDIARY PIPELINES (Media Extraction, Translation, Script Scaffolding)
extract_media_components($htmlContent, $targetDirFs, $NEW_PATH, $NEW_FILENAME);
translate_and_save_descriptions($postDescription, $targetDirFs, $NEW_FILENAME);
create_bswp_script($templatePath, $targetDirFs, $NEW_PATH, $postTitle, $NEW_FILENAME, $slug, $indexHtmlUrl);

// 9. RECORD PROFILE & TRANSMIT NOTIFICATION
$postcardUrl = $baseUrl . $folderName . "/index.html";
$documentsInfo = "";
if (!empty($uploadedDocuments)) {
    $documentsInfo = "\nDOCUMENTS: " . count($uploadedDocuments);
    foreach ($uploadedDocuments as $idx => $doc) {
        $documentsInfo .= "\n  Doc " . ($idx + 1) . ": " . $doc['name'] . " (" . $doc['title'] . ")";
    }
}
$profileText = "TITLE: $postTitle\nDESCRIPTION: $postDescription\nFNAME: $fname\nLNAME: $lname\nPHONE: $phone\nEMAIL: $email\nWEIXIN: $weixin\nADDRESS: $address\nURL: $postcardUrl\nFOLDER: $folderName\nDATE: $currentDate$documentsInfo";
file_put_contents($targetDirFs . "profile.txt", $profileText);

// post.json identifies the post: find_post_by_title() matches its title
$now = date('c');
file_put_contents($targetDirFs . "post.json", json_encode([
    'title'       => $postTitle,
    'customer_id' => (int)$customer['id'],
    'created'     => $isUpdate && !empty($existingPost['created']) ? $existingPost['created'] : $now,
    'updated'     => $now,
], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));

// 8.5 PUBLISH: swap the staged post into place (replacing an updated post)
$oldDirFs = null;
if ($isUpdate && is_dir($finalDirFs)) {
    $oldDirFs = $userDirFs . ".old-" . bin2hex(random_bytes(6));
    rename($finalDirFs, $oldDirFs);
}
if (!rename(rtrim($targetDirFs, "/"), $finalDirFs)) {
    if ($oldDirFs) { rename($oldDirFs, $finalDirFs); } // put the old post back
    error_log("test3.php: could not publish $targetDirFs to $finalDirFs");
    respond_json(['ok' => false, 'error' => "Your post couldn't be saved. Please try again."]);
}
if ($oldDirFs) { remove_dir($oldDirFs); }
if ($userLock) { flock($userLock, LOCK_UN); fclose($userLock); }

// Build Email Content
$emailSubject = ($isUpdate ? "Updated" : "New") . " Blue Sky Post: " . $postTitle;
$emailBody = $isUpdate ? "A post has been updated.\n\n" : "A new post has been submitted.\n\n";

$emailBody .= "=== POST INFORMATION ===\n";
$emailBody .= "Title: " . $postTitle . "\n";
$emailBody .= "Description: " . $postDescription . "\n\n";

$emailBody .= "=== POSTED BY ===\n";
$emailBody .= "Name: " . $fname . " " . $lname . "\n";
$emailBody .= "Email: " . $email . "\n";
$emailBody .= "Phone: " . $phone . "\n";
$emailBody .= "WeChat ID: " . $weixin . "\n";
$emailBody .= "Address: " . $address . "\n\n";

$emailBody .= "=== MEDIA INFORMATION ===\n";
$emailBody .= "Total Files: " . count($uploadedFiles) . "\n";
foreach ($uploadedFiles as $idx => $item) {
    $emailBody .= ($idx + 1) . ". " . $item['name'];
    if (!empty($item['caption'])) {
        $emailBody .= " - Caption: " . $item['caption'];
    }
    $emailBody .= "\n";
}
$emailBody .= "\n";

if (!empty($uploadedDocuments)) {
    $emailBody .= "=== DOCUMENTS ===\n";
    $emailBody .= "Total Documents: " . count($uploadedDocuments) . "\n";
    foreach ($uploadedDocuments as $idx => $doc) {
        $emailBody .= ($idx + 1) . ". " . $doc['name'] . " - Title: " . $doc['title'] . "\n";
    }
    $emailBody .= "\n";
}

if (!empty($uploadedTexts)) {
    $emailBody .= "=== TEXT ===\n";
    $emailBody .= "Total Text Pieces: " . count($uploadedTexts) . "\n";
    $n = 0;
    foreach ($uploadedTexts as $t) {
        $plain = trim(preg_replace('/\s+/u', ' ', html_entity_decode(strip_tags(str_replace(['</p>', '<br>', '</li>'], ' ', $t['html'])), ENT_QUOTES | ENT_HTML5, 'UTF-8')));
        // First 100 characters (UTF-8 safe without needing mbstring)
        preg_match('/^.{0,100}/su', $plain, $m);
        $excerpt = $m[0] . (strlen($m[0]) < strlen($plain) ? '...' : '');
        $emailBody .= (++$n) . ". " . $excerpt . "\n";
    }
    $emailBody .= "\n";
}

$emailBody .= "=== ACCESS INFORMATION ===\n";
$emailBody .= "Post URL: " . $indexHtmlUrl . "\n";
$emailBody .= "Marketplace View URL: " . $phpScriptUrl . "\n";
$emailBody .= "Folder: " . $folderName . "\n";
$emailBody .= "Submitted: " . $currentDate . "\n";
$emailBody .= "IP Address: " . ($_SERVER['REMOTE_ADDR'] ?? '127.0.0.1') . "\n";

$headers = "From: noreply@datacommlab.com\r\n";
if (!empty($email)) {
    $headers .= "Reply-To: " . $email . "\r\n";
}
$headers .= "Content-Type: text/plain; charset=UTF-8\r\n";

mail($adminEmail, $emailSubject, $emailBody, $headers);

// 10. RESPOND TO MOBILE APP
respond_json([
    'ok' => true,
    'url' => $postcardUrl,
    'action' => $isUpdate ? 'updated' : 'created'
]);


// ============================================================
// HELPER PIPELINE FUNCTIONS
// ============================================================

function respond_json(array $data) {
    header('Content-Type: application/json');
    echo json_encode($data, JSON_UNESCAPED_SLASHES);
    exit;
}

/**
 * Connects to the bluesky database. The settings (and password) live in
 * $DOCUMENT_ROOT/includes/bluesky_db.php, outside git; see
 * includes/bluesky_db.php.example.
 */
function bluesky_pdo($configPath) {
    if (!is_readable($configPath)) {
        throw new RuntimeException("missing DB config $configPath");
    }
    $c = include $configPath;
    return new PDO(
        "mysql:host={$c['host']};dbname={$c['dbname']};charset=utf8mb4",
        $c['user'],
        $c['pass'],
        [
            PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            PDO::ATTR_EMULATE_PREPARES   => false,
        ]
    );
}

/** The user's customer record for this app, or null (email match ignores case). */
function find_customer(PDO $pdo, $email, $appCode) {
    $email = trim((string)$email);
    if ($email === '') return null;
    $stmt = $pdo->prepare(
        "SELECT id, first_name, last_name, email FROM customers WHERE email = ? AND app_code = ? LIMIT 1"
    );
    $stmt->execute([$email, $appCode]);
    $row = $stmt->fetch();
    return $row ?: null;
}

/** First_Last_ID, e.g. Tony_Shen_12. Letters and digits only in the names. */
function user_dir_name(array $customer) {
    $parts = [];
    foreach ([$customer['first_name'], $customer['last_name']] as $name) {
        $clean = preg_replace("/[^a-zA-Z0-9]/", "", (string)$name);
        if ($clean !== '') $parts[] = $clean;
    }
    if (!$parts) $parts[] = "User"; // e.g. a name written only in Chinese
    $parts[] = (int)$customer['id'];
    return implode("_", $parts);
}

/** Titles match ignoring case and extra spaces. */
function normalize_title($title) {
    $title = trim(preg_replace('/\s+/u', ' ', (string)$title));
    return function_exists('mb_strtolower') ? mb_strtolower($title, 'UTF-8') : strtolower($title);
}

/**
 * The user's existing post with this title: ['folder' => name, 'created' => date],
 * or null. Each post folder has a post.json naming its title.
 */
function find_post_by_title($userDirFs, $title) {
    $want = normalize_title($title);
    foreach (glob($userDirFs . "*/post.json") ?: [] as $file) {
        $info = json_decode((string)file_get_contents($file), true);
        if (is_array($info) && isset($info['title']) && normalize_title($info['title']) === $want) {
            return ['folder' => basename(dirname($file)), 'created' => $info['created'] ?? null];
        }
    }
    return null;
}

/** A folder name for a new post: the slug, or slug-2, slug-3... if taken. */
function new_post_folder($userDirFs, $slug) {
    $name = $slug;
    for ($n = 2; file_exists($userDirFs . $name); $n++) {
        $name = $slug . "-" . $n;
    }
    return $name;
}

function remove_dir($dir) {
    $dir = rtrim($dir, "/");
    if (!is_dir($dir) || is_link($dir)) return;
    foreach (scandir($dir) as $entry) {
        if ($entry === '.' || $entry === '..') continue;
        $path = $dir . "/" . $entry;
        if (is_dir($path) && !is_link($path)) {
            remove_dir($path);
        } else {
            unlink($path);
        }
    }
    rmdir($dir);
}

/**
 * Reduce text HTML from the app's editor to safe formatting markup.
 * Keeps: p, div, br, b, strong, i, em, u, ul, ol, li, h3, h4, blockquote, span,
 * a text-align style, and links (<a>) whose href is http(s), mailto or tel;
 * links open in a new tab with rel="noopener noreferrer nofollow". Drops
 * scripts/styles/embeds with their content, unwraps any other tag (keeping
 * its text), and removes every other attribute (on*, src, class, styles...).
 */
function sanitize_article_html($html) {
    $html = trim((string)$html);
    if ($html === '') return '';

    // Without the dom extension, publish the text safely (formatting is lost)
    if (!class_exists('DOMDocument')) {
        $html = preg_replace('#<(script|style|iframe|noscript|template)\b.*?</\1\s*>#is', '', $html);
        $text = html_entity_decode(strip_tags(preg_replace('#<(br|/p|/div|/li|/h[1-6])\b[^>]*>#i', "\n", $html)), ENT_QUOTES | ENT_HTML5, 'UTF-8');
        $out = '';
        foreach (preg_split("/\n/", trim($text)) as $line) {
            $out .= '<p>' . ($line === '' ? '<br>' : htmlspecialchars($line, ENT_QUOTES)) . '</p>';
        }
        return $out;
    }

    $doc = new DOMDocument();
    $prev = libxml_use_internal_errors(true);
    // Use <body> itself as the container: a wrapper <div> could be closed
    // early by a stray "</div>" in the input, dropping the rest. Document-level
    // tags never belong in an article and would end the body early, so strip
    // them (everything else is still sanitized below).
    $html = preg_replace('#</?(html|head|body)\b[^>]*>#i', '', $html);
    $doc->loadHTML(
        '<?xml encoding="UTF-8"><html><body>' . $html . '</body></html>',
        LIBXML_NONET
    );
    libxml_clear_errors();
    libxml_use_internal_errors($prev);

    $root = $doc->getElementsByTagName('body')->item(0);
    if (!$root) return '';
    sanitize_article_node($root);

    $out = '';
    foreach ($root->childNodes as $child) {
        $out .= $doc->saveHTML($child);
    }
    return trim($out);
}

function sanitize_article_node(DOMNode $node) {
    static $allowed = ['a', 'p', 'div', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li',
                       'h3', 'h4', 'blockquote', 'span'];
    static $dropWithContent = ['script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed',
                               'applet', 'noscript', 'template', 'svg', 'math', 'head', 'title',
                               'link', 'meta', 'base', 'form', 'input', 'button', 'textarea',
                               'select', 'option', 'video', 'audio', 'img', 'canvas'];

    // Copy the list first: children are removed/moved while iterating.
    foreach (iterator_to_array($node->childNodes) as $child) {
        if ($child instanceof DOMElement) {
            $tag = strtolower($child->tagName);

            if (in_array($tag, $dropWithContent, true)) {
                $node->removeChild($child);
                continue;
            }

            sanitize_article_node($child);

            // Links: keep only http(s), mailto and tel targets
            $href = null;
            if ($tag === 'a') {
                $raw = trim(html_entity_decode($child->getAttribute('href'), ENT_QUOTES | ENT_HTML5, 'UTF-8'));
                if (preg_match('#^(https?://[^\s<>"\x00-\x1f]+|mailto:[^\s<>"\x00-\x1f]+|tel:[0-9+().\- ]+)$#i', $raw)) {
                    $href = $raw;
                }
            }

            // Keep only a text-align value, whether from style="" or align=""
            $align = null;
            if (preg_match('/text-align\s*:\s*(left|center|right|justify)\b/i', $child->getAttribute('style'), $m)) {
                $align = strtolower($m[1]);
            } elseif (preg_match('/^\s*(left|center|right|justify)\s*$/i', $child->getAttribute('align'), $m)) {
                $align = strtolower($m[1]);
            }
            $attrNames = [];
            foreach ($child->attributes as $attr) {
                $attrNames[] = $attr->nodeName;
            }
            foreach ($attrNames as $name) {
                $child->removeAttribute($name);
            }

            // Unwrap tags that aren't allowed, spans that no longer carry
            // anything, and links whose target isn't safe (keep their text)
            if (!in_array($tag, $allowed, true)
                || ($tag === 'span' && $align === null)
                || ($tag === 'a' && $href === null)) {
                while ($child->firstChild) {
                    $node->insertBefore($child->firstChild, $child);
                }
                $node->removeChild($child);
                continue;
            }

            if ($tag === 'a') {
                $child->setAttribute('href', $href);
                $child->setAttribute('target', '_blank');
                $child->setAttribute('rel', 'noopener noreferrer nofollow');
            } elseif ($align !== null) {
                $child->setAttribute('style', 'text-align: ' . $align . ';');
            }
        } elseif (!($child instanceof DOMText)) {
            // comments, processing instructions, CDATA
            $node->removeChild($child);
        }
    }
}

/**
 * Handles automatic text translation loops and scaffolds clean .htm files under /contents/
 */
function translate_and_save_descriptions($description, $targetDirFs, $NEW_FILENAME) {
    $languages = [
        'en' => '', // No translation needed for source language
        'es' => 'es',
        'zh' => 'zh-CN' // Google API uses zh-CN for Simplified Chinese
    ];

    foreach ($languages as $langFolder => $apiLangCode) {
        $subFolder = $targetDirFs . "contents/" . $langFolder;
        if (!is_dir($subFolder)) {
            mkdir($subFolder, 0755, true);
        }

        if ($langFolder === 'en') {
            $translatedText = $description;
        } else {
            $translatedText = call_translation_api($description, $apiLangCode);
        }

        // Convert newlines to breaks for safe inclusion into template variables
        $formattedHtml = nl2br(htmlspecialchars($translatedText));
        file_put_contents($subFolder . "/" . $NEW_FILENAME, $formattedHtml);
    }
}

/**
 * Connects securely to fallback public edge translator arrays
 */
function call_translation_api($text, $targetLang) {
    if (empty($text)) return "";

    $url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" . $targetLang . "&dt=t&q=" . urlencode($text);

    $ch = curl_init();
    curl_setopt($ch, CURLOPT_URL, $url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, 1);
    curl_setopt($ch, CURLOPT_USERAGENT, "Mozilla/5.0 (Windows NT 10.0; Win64; x64)");
    curl_setopt($ch, CURLOPT_TIMEOUT, 10);

    $response = curl_exec($ch);
    curl_close($ch);

    if ($response === false) {
        return $text; // Fallback to raw text if connection drops
    }

    $result = json_decode($response, true);
    if (!empty($result[0])) {
        $translatedStr = "";
        foreach ($result[0] as $sentence) {
            $translatedStr .= $sentence[0];
        }
        return $translatedStr;
    }

    return $text;
}


/**
 * Parses image/video chunks from index.html HTML and writes:
 *   images/<NEW_FILENAME>
 *   videos/<NEW_FILENAME>
 * using NEW_PATH-based URLs, no thumbnails.
 */
function extract_media_components($html, $targetDirFs, $NEW_PATH, $NEW_FILENAME) {
    // 1. Ensure target subdirectories exist
    $imagesDirFs = $targetDirFs . "images";
    $videosDirFs = $targetDirFs . "videos";

    if (!is_dir($imagesDirFs)) mkdir($imagesDirFs, 0755, true);
    if (!is_dir($videosDirFs)) mkdir($videosDirFs, 0755, true);

    // 2. Parse images: <div class='media-item'><img src='...'><p class='caption'>...</p></div>
    preg_match_all(
        "/<div class=['\"]media-item['\"]>\s*<img[^>]*src=['\"]([^'\"]+)['\"][^>]*>(?:\s*<p class=['\"]caption['\"]>(.*?)<\/p>)?\s*<\/div>/si",
        $html,
        $imgMatches,
        PREG_SET_ORDER
    );

    // 3. Parse videos: <div class='media-item'><video src='...'></video><p class='caption'>...</p></div>
    preg_match_all(
        "/<div class=['\"]media-item['\"]>\s*<video[^>]*src=['\"]([^'\"]+)['\"][^>]*>.*?<\/video>(?:\s*<p class=['\"]caption['\"]>(.*?)<\/p>)?\s*<\/div>/si",
        $html,
        $vidMatches,
        PREG_SET_ORDER
    );

    // 4. Build images/<NEW_FILENAME>
    $imgHtml = "<div class=\"gallery-block\">\n";
    foreach ($imgMatches as $m) {
        $filename = trim($m[1]);
        $caption  = isset($m[2]) ? trim($m[2]) : '';
        $imgHtml .= "    <img src=\"{$NEW_PATH}/{$filename}\" data-caption=\"" . htmlspecialchars($caption, ENT_QUOTES) . "\">\n";
    }
    $imgHtml .= "</div>\n";
    file_put_contents($imagesDirFs . "/" . $NEW_FILENAME, $imgHtml);

    // 5. Build videos/<NEW_FILENAME> (no thumbnails)
    $vidHtml = "<table>\n    <tr><th>Videos</th></tr>\n";
    foreach ($vidMatches as $m) {
        $filename = trim($m[1]);
        $caption  = isset($m[2]) ? trim($m[2]) : '';

        $vidHtml .= "    <tr>\n";
        $vidHtml .= "      <td>\n";
        $vidHtml .= "        <video class=\"gallery-video\" controls>\n";
        $vidHtml .= "            <source src=\"{$NEW_PATH}/{$filename}\" type=\"video/mp4\">\n";
        $vidHtml .= "        </video>\n";
        $vidHtml .= "        <div class=\"video-caption\">" . htmlspecialchars($caption, ENT_QUOTES) . "</div>\n";
        $vidHtml .= "      </td>\n";
        $vidHtml .= "    </tr>\n";
    }
    $vidHtml .= "</table>\n";
    file_put_contents($videosDirFs . "/" . $NEW_FILENAME, $vidHtml);
}


/**
 * Modernized BSWP Script Generator
 * - Updates template2.php safely
 * - Rewrites ONLY $NEW_PATH-based .htm references
 * - Leaves $DEFAULT_PATH references untouched
 * - Injects correct title, NEW_PATH, NEW_FILENAME
 * - Inserts switch button above <h3>
 * - Ensures images/videos/contents/links/forms all point to NEW_PATH
 */
function create_bswp_script($templatePath, $targetDirFs, $NEW_PATH, $NEW_TITLE, $NEW_FILENAME, $slug, $indexHtmlUrl) {

    if (!file_exists($templatePath)) {
        return false;
    }

    // Load template2.php
    $templateContent = file_get_contents($templatePath);

    // ------------------------------------------------------------
    // 1. Replace the PHP title line
    // ------------------------------------------------------------
    $templateContent = preg_replace(
        '/<\?php\s+\$title\s*=\s*["\'].*?["\'];/',
        '<?php $title = "' . addslashes($NEW_TITLE) . '";',
        $templateContent
    );

    // ------------------------------------------------------------
    // 2. Inject switch button ABOVE <h3>
    // ------------------------------------------------------------
    $switchButton = '<a href="' . $indexHtmlUrl . '" style="display:inline-block; background:#28a745; color:white; padding:8px 12px; text-decoration:none; border-radius:4px; font-weight:bold; margin-bottom:15px;">Switch to Standard Post View (HTML)</a><br>';

    $templateContent = preg_replace(
        '/<h3([^>]*)>.*?<\/h3>/i',
        $switchButton . '<h3$1>' . $NEW_TITLE . '</h3>',
        $templateContent
    );

    // ------------------------------------------------------------
    // 3. Replace NEW_PATH, NEW_TITLE, NEW_FILENAME variables
    // ------------------------------------------------------------
    $templateContent = preg_replace('/\$NEW_PATH\s*=\s*".*?";/',     '$NEW_PATH = "' . $NEW_PATH . '";',     $templateContent);
    $templateContent = preg_replace('/\$NEW_TITLE\s*=\s*".*?";/',    '$NEW_TITLE = "' . addslashes($NEW_TITLE) . '";', $templateContent);
    $templateContent = preg_replace('/\$NEW_FILENAME\s*=\s*".*?";/', '$NEW_FILENAME = "' . $NEW_FILENAME . '";', $templateContent);

    // ------------------------------------------------------------
    // 4. Rewrite ONLY $NEW_PATH .htm references
    //    Leave $DEFAULT_PATH references untouched
    // ------------------------------------------------------------
    $lines = explode("\n", $templateContent);

    foreach ($lines as &$line) {
        // Only rewrite if the line uses $NEW_PATH
        if (strpos($line, '$NEW_PATH') !== false && strpos($line, '.htm') !== false) {
            $line = preg_replace('/\/([^\/]+?\.(html?))";/', '/' . $NEW_FILENAME . '";', $line);
        }
    }
    unset($line);

    $templateContent = implode("\n", $lines);

    // ------------------------------------------------------------
    // 5. Ensure links directory exists and create empty link file
    // ------------------------------------------------------------
    $linksDir = $targetDirFs . "links";
    if (!is_dir($linksDir)) mkdir($linksDir, 0755, true);

    if (!file_exists($linksDir . "/" . $NEW_FILENAME)) {
        file_put_contents($linksDir . "/" . $NEW_FILENAME, "");
    }

    // ------------------------------------------------------------
    // 6. Write final bswp script
    // ------------------------------------------------------------
    $scriptsDir = $targetDirFs . "scripts";
    if (!is_dir($scriptsDir)) mkdir($scriptsDir, 0755, true);

    file_put_contents($scriptsDir . "/bswp-" . $slug . ".php", $templateContent);

    return true;
}
