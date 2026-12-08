package io.github.try2love.codexbridge;

import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.zip.GZIPInputStream;

/** Content-addressed cross-origin disk cache for immutable SHA-256 versioned static assets. */
final class AssetDiskCache {
 static final long MAX_BYTES = 24L * 1024L * 1024L;
 static final int MAX_SINGLE_BYTES = 8 * 1024 * 1024;
 private static final Map<String, String[]> MIME = new HashMap<>();
 static {
  MIME.put(".js", new String[]{"text/javascript", "utf-8"});
  MIME.put(".mjs", new String[]{"text/javascript", "utf-8"});
  MIME.put(".css", new String[]{"text/css", "utf-8"});
  MIME.put(".png", new String[]{"image/png", null});
  MIME.put(".svg", new String[]{"image/svg+xml", "utf-8"});
  MIME.put(".woff2", new String[]{"font/woff2", null});
  MIME.put(".woff", new String[]{"font/woff", null});
  MIME.put(".ttf", new String[]{"font/ttf", null});
  MIME.put(".bcmap", new String[]{"application/octet-stream", null});
  MIME.put(".pfb", new String[]{"application/octet-stream", null});
  MIME.put(".webmanifest", new String[]{"application/manifest+json", "utf-8"});
 }

 private final File dir;
 private final Object lock = new Object();

 AssetDiskCache(File cacheRoot) {
  this.dir = new File(cacheRoot, "bridge-immutable-assets");
 }

 WebResourceResponse intercept(WebResourceRequest request, String allowedOrigin) {
  if (request == null || allowedOrigin == null) return null;
  if (!"GET".equalsIgnoreCase(request.getMethod())) return null;
  Uri uri = request.getUrl();
  if (uri == null) return null;
  String scheme = uri.getScheme();
  if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return null;
  String host = uri.getHost();
  if (host == null || "127.0.0.1".equals(host) || "localhost".equalsIgnoreCase(host) || "::1".equals(host) || "[::1]".equals(host)) {
   return null;
  }
  String url = uri.toString();
  if (!GatewayURL.sameOrigin(url, allowedOrigin)) return null;
  String path;
  try {
   path = GatewayURL.apiPath(url, allowedOrigin);
  } catch (Exception invalid) {
   return null;
  }
  if (path == null || path.isEmpty() || path.contains("..") || path.startsWith("/api/")) return null;
  String ext = extension(path);
  String[] mime = MIME.get(ext);
  if (mime == null) return null;
  String version = uri.getQueryParameter("v");
  if (version == null || !version.matches("[0-9a-f]{64}")) return null;

  File cached = new File(dir, version + ext);
  synchronized (lock) {
   if (cached.isFile() && cached.length() > 0L) {
    try {
     cached.setLastModified(System.currentTimeMillis());
     return response(mime, new FileInputStream(cached));
    } catch (Exception ignored) {
     cached.delete();
    }
   }
  }

  HttpURLConnection conn = null;
  try {
   conn = (HttpURLConnection) new URL(url).openConnection();
   conn.setInstanceFollowRedirects(false);
   conn.setConnectTimeout(8000);
   conn.setReadTimeout(15000);
   conn.setRequestProperty("Accept-Encoding", "gzip");
   Map<String, String> reqHeaders = request.getRequestHeaders();
   if (reqHeaders != null) {
    String ua = reqHeaders.get("User-Agent");
    if (ua != null) conn.setRequestProperty("User-Agent", ua);
   }
   String cookie = CookieManager.getInstance().getCookie(url);
   if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
   if (conn.getResponseCode() != HttpURLConnection.HTTP_OK) return null;

   InputStream raw = conn.getInputStream();
   String encoding = conn.getContentEncoding();
   InputStream stream = "gzip".equalsIgnoreCase(encoding) ? new GZIPInputStream(raw) : raw;
   byte[] bytes = readBounded(stream);
   if (bytes == null) return null;
   if (!sha256Hex(bytes).equals(version)) return null;

   writeAtomic(cached, bytes);
   return response(mime, new ByteArrayInputStream(bytes));
  } catch (Throwable ignored) {
   return null;
  } finally {
   if (conn != null) conn.disconnect();
  }
 }

 private WebResourceResponse response(String[] mime, InputStream stream) {
  Map<String, String> headers = new HashMap<>();
  headers.put("Cache-Control", "public, max-age=31536000, immutable");
  return new WebResourceResponse(mime[0], mime[1], HttpURLConnection.HTTP_OK, "OK", headers, stream);
 }

 private static String extension(String path) {
  int slash = path.lastIndexOf('/');
  int dot = path.lastIndexOf('.');
  if (dot <= slash) return "";
  return path.substring(dot).toLowerCase(Locale.ROOT);
 }

 private static byte[] readBounded(InputStream in) throws Exception {
  ByteArrayOutputStream out = new ByteArrayOutputStream();
  byte[] buf = new byte[16384];
  int total = 0;
  int n;
  try (InputStream src = in) {
   while ((n = src.read(buf)) != -1) {
    total += n;
    if (total > MAX_SINGLE_BYTES) return null;
    out.write(buf, 0, n);
   }
  }
  return out.toByteArray();
 }

 private static String sha256Hex(byte[] bytes) throws Exception {
  byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
  StringBuilder hex = new StringBuilder(digest.length * 2);
  for (byte b : digest) hex.append(Character.forDigit((b >> 4) & 0xF, 16)).append(Character.forDigit(b & 0xF, 16));
  return hex.toString();
 }

 private void writeAtomic(File target, byte[] bytes) {
  synchronized (lock) {
   try {
    if (!dir.exists() && !dir.mkdirs()) return;
    if (target.isFile() && target.length() == bytes.length) {
     target.setLastModified(System.currentTimeMillis());
     return;
    }
    File tmp = new File(dir, target.getName() + "." + UUID.randomUUID() + ".tmp");
    try (FileOutputStream out = new FileOutputStream(tmp)) {
     out.write(bytes);
    }
    if (!tmp.renameTo(target)) tmp.delete();
    pruneLocked();
   } catch (Exception ignored) {
   }
  }
 }

 private void pruneLocked() {
  File[] files = dir.listFiles(file -> file.isFile() && !file.getName().endsWith(".tmp"));
  if (files == null || files.length == 0) return;
  long total = 0L;
  for (File f : files) total += f.length();
  if (total <= MAX_BYTES) return;
  Arrays.sort(files, Comparator.comparingLong(File::lastModified));
  for (File f : files) {
   if (total <= MAX_BYTES) break;
   long len = f.length();
   if (f.delete()) total -= len;
  }
 }
}
