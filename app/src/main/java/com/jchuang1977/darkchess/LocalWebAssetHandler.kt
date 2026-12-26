package com.jchuang1977.darkchess

import android.content.res.AssetManager
import android.net.Uri
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * Serves bundled Vite/WASM assets from `assets/web/` over a virtual HTTPS origin
 * (`https://appassets.androidplatform.net/`), ensuring:
 * - ES Modules & Web Workers load without file:// CORS errors
 * - `.wasm` files return strict `application/wasm` MIME type for WebAssembly.instantiateStreaming
 * - Secure context is active (`crypto.subtle` + `wss://` public MQTT brokers work seamlessly)
 */
class LocalWebAssetHandler(
    private val assets: AssetManager,
    private val assetRoot: String = "web"
) {
    companion object {
        const val VIRTUAL_HOST = "appassets.androidplatform.net"
        const val VIRTUAL_ORIGIN = "https://$VIRTUAL_HOST"
    }

    fun shouldIntercept(uri: Uri?): WebResourceResponse? {
        if (uri == null || uri.scheme != "https" || uri.host != VIRTUAL_HOST) {
            return null
        }

        val rawPath = (uri.path ?: "/").removePrefix("/").ifEmpty { "index.html" }
        // Guard against directory traversal
        if (rawPath.contains("..") || rawPath.startsWith("/")) {
            return notFoundResponse()
        }

        val assetPath = "$assetRoot/$rawPath"
        return try {
            val stream = assets.open(assetPath)
            val mimeType = detectMimeType(rawPath)
            val encoding = if (isTextMime(mimeType)) "UTF-8" else null
            WebResourceResponse(
                mimeType,
                encoding,
                200,
                "OK",
                mapOf(
                    "Access-Control-Allow-Origin" to VIRTUAL_ORIGIN,
                    "Cross-Origin-Resource-Policy" to "same-origin",
                    "Cache-Control" to "no-cache"
                ),
                stream
            )
        } catch (_: IOException) {
            notFoundResponse()
        }
    }

    private fun detectMimeType(path: String): String {
        val ext = path.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "html", "htm" -> "text/html"
            "js", "mjs" -> "application/javascript"
            "css" -> "text/css"
            "wasm" -> "application/wasm"
            "json" -> "application/json"
            "svg" -> "image/svg+xml"
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "webp" -> "image/webp"
            "ico" -> "image/x-icon"
            "woff2" -> "font/woff2"
            else -> "application/octet-stream"
        }
    }

    private fun isTextMime(mime: String): Boolean {
        return mime.startsWith("text/") ||
            mime == "application/javascript" ||
            mime == "application/json" ||
            mime == "image/svg+xml"
    }

    private fun notFoundResponse(): WebResourceResponse {
        return WebResourceResponse(
            "text/plain",
            "UTF-8",
            404,
            "Not Found",
            mapOf("Cache-Control" to "no-cache"),
            ByteArrayInputStream("Not Found".toByteArray(Charsets.UTF_8))
        )
    }
}
