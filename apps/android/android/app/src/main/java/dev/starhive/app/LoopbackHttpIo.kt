package dev.starhive.app

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream

class PayloadTooLargeException(msg: String) : Exception(msg)

class BadRequestException(msg: String) : Exception(msg)

/**
 * Pure HTTP/1.1 loopback framing helpers for `LocalProxyServer`:
 * bounded header/body reading (supporting both `Content-Length` and `Transfer-Encoding: chunked`),
 * bounded upstream response reading, cookie parsing, and strict `apiErrorResponseSchema` formatting.
 */
object LoopbackHttpIo {
    const val MAX_HEADER_BYTES = 32 * 1024
    const val MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024
    const val MAX_RESPONSE_BODY_BYTES = 32 * 1024 * 1024

    fun readHttpHeaders(input: BufferedInputStream): String? {
        val buf = ByteArrayOutputStream()
        var matched = 0
        while (buf.size() < MAX_HEADER_BYTES) {
            val b = input.read()
            if (b == -1) return null
            buf.write(b)
            matched = when {
                (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) return String(buf.toByteArray(), Charsets.ISO_8859_1).trimEnd()
        }
        return null
    }

    fun readRequestBody(input: BufferedInputStream, headers: Map<String, String>): ByteArray {
        val te = headers["transfer-encoding"]?.lowercase()
        val maxBytes = MAX_REQUEST_BODY_BYTES.toLong()
        if (te != null && te.contains("chunked")) {
            val out = ByteArrayOutputStream()
            while (true) {
                val sizeLine = readAsciiLine(input) ?: throw EOFException("unexpected EOF in chunked body")
                val sizeHex = sizeLine.substringBefore(';').trim()
                if (sizeHex.isEmpty() || !sizeHex.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
                    throw BadRequestException("invalid chunk size")
                }
                val chunkSize = sizeHex.toLongOrNull(16)
                    ?: throw PayloadTooLargeException("chunk size exceeds limit")
                if (chunkSize == 0L) {
                    while (true) {
                        val trailer = readAsciiLine(input) ?: break
                        if (trailer.isEmpty()) break
                    }
                    break
                }
                if (chunkSize !in 0L..maxBytes || out.size().toLong() + chunkSize > maxBytes) {
                    throw PayloadTooLargeException("chunked payload too large")
                }
                out.write(readExact(input, chunkSize.toInt()))
                val crlf = readAsciiLine(input) ?: throw EOFException("unexpected EOF after chunk data")
                if (crlf.isNotEmpty()) {
                    throw BadRequestException("malformed chunk terminator")
                }
            }
            return out.toByteArray()
        }
        val rawContentLength = headers["content-length"]?.trim()
        if (rawContentLength.isNullOrEmpty()) return ByteArray(0)
        if (!rawContentLength.all { it in '0'..'9' }) {
            throw BadRequestException("invalid Content-Length")
        }
        val contentLength = rawContentLength.toLongOrNull()
            ?: throw PayloadTooLargeException("Content-Length exceeds limit")
        if (contentLength !in 0L..maxBytes) {
            throw PayloadTooLargeException("payload too large")
        }
        return if (contentLength > 0L) readExact(input, contentLength.toInt()) else ByteArray(0)
    }

    fun readBoundedUpstreamBody(stream: InputStream?): ByteArray {
        if (stream == null) return ByteArray(0)
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n <= 0) break
            total += n
            if (total > MAX_RESPONSE_BODY_BYTES) {
                throw PayloadTooLargeException("upstream response exceeds 32 MiB")
            }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    fun extractCookieValue(setCookies: List<String>, name: String): String? {
        for (hdr in setCookies) {
            val first = hdr.substringBefore(';').trim()
            val eq = first.indexOf('=')
            if (eq > 0 && first.substring(0, eq).trim() == name) {
                return first.substring(eq + 1).trim()
            }
        }
        return null
    }

    fun writeApiError(output: OutputStream, status: Int, code: String, message: String) {
        val body = JSONObject()
            .put("error", JSONObject().put("code", code).put("message", message))
            .toString()
        writeJson(output, status, body)
    }

    fun writeJson(output: OutputStream, status: Int, json: String) {
        writeRawResponse(output, status, "application/json; charset=utf-8", json.toByteArray(Charsets.UTF_8))
    }

    fun writeRawResponse(output: OutputStream, status: Int, contentType: String, body: ByteArray) {
        if (status == 204 || status == 304) {
            val head = "HTTP/1.1 $status ${reasonPhrase(status)}\r\n" +
                "Cache-Control: no-store\r\n" +
                "X-Content-Type-Options: nosniff\r\n" +
                "Connection: close\r\n\r\n"
            output.write(head.toByteArray(Charsets.US_ASCII))
            output.flush()
            return
        }
        val head = "HTTP/1.1 $status ${reasonPhrase(status)}\r\n" +
            "Content-Type: $contentType\r\n" +
            "Content-Length: ${body.size}\r\n" +
            "Cache-Control: no-store\r\n" +
            "X-Content-Type-Options: nosniff\r\n" +
            "Connection: close\r\n\r\n"
        output.write(head.toByteArray(Charsets.US_ASCII))
        output.write(body)
        output.flush()
    }

    fun guessMime(path: String): String = when {
        path.endsWith(".html") -> "text/html; charset=utf-8"
        path.endsWith(".js") || path.endsWith(".mjs") -> "application/javascript; charset=utf-8"
        path.endsWith(".css") -> "text/css; charset=utf-8"
        path.endsWith(".svg") -> "image/svg+xml"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".json") -> "application/json; charset=utf-8"
        path.endsWith(".woff2") -> "font/woff2"
        else -> "application/octet-stream"
    }

    private fun readAsciiLine(input: BufferedInputStream): String? {
        val buf = ByteArrayOutputStream()
        while (buf.size() < 8192) {
            val b = input.read()
            if (b == -1) return if (buf.size() == 0) null else String(buf.toByteArray(), Charsets.ISO_8859_1)
            if (b == '\n'.code) {
                return String(buf.toByteArray(), Charsets.ISO_8859_1).removeSuffix("\r")
            }
            buf.write(b)
        }
        return null
    }

    private fun readExact(input: BufferedInputStream, length: Int): ByteArray {
        val out = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val n = input.read(out, offset, length - offset)
            if (n <= 0) throw EOFException("unexpected EOF after $offset of $length bytes")
            offset += n
        }
        return out
    }

    private fun reasonPhrase(code: Int): String = when (code) {
        200 -> "OK"
        204 -> "No Content"
        302 -> "Found"
        304 -> "Not Modified"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        413 -> "Payload Too Large"
        502 -> "Bad Gateway"
        503 -> "Service Unavailable"
        else -> "Status"
    }
}
