package com.sih26223.sensing.crypto

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.nio.charset.StandardCharsets
import kotlin.math.abs
import kotlin.math.truncate

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS).
 * Produces deterministic UTF-8 bytes matching the backend gateway's canonicalJson.js.
 */
object CanonicalJson {

    fun canonicalize(value: Any?): String {
        val sb = StringBuilder()
        writeValue(sb, value)
        return sb.toString()
    }

    fun canonicalizeBytes(value: Any?): ByteArray =
        canonicalize(value).toByteArray(StandardCharsets.UTF_8)

    private fun writeValue(sb: StringBuilder, value: Any?) {
        when (value) {
            null, JSONObject.NULL -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is Int -> sb.append(value.toString())
            is Long -> sb.append(value.toString())
            is Float -> writeDouble(sb, value.toDouble())
            is Double -> writeDouble(sb, value)
            is BigDecimal -> writeDouble(sb, value.toDouble())
            is Number -> writeDouble(sb, value.toDouble())
            is String -> writeEscapedString(sb, value)
            is JSONObject -> {
                val map = LinkedHashMap<String, Any?>()
                val it = value.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    map[k] = value.get(k)
                }
                writeMap(sb, map)
            }
            is Map<*, *> -> {
                val map = LinkedHashMap<String, Any?>()
                for ((k, v) in value) {
                    if (k is String && v !== Unit) {
                        map[k] = v
                    }
                }
                writeMap(sb, map)
            }
            is JSONArray -> {
                sb.append('[')
                for (i in 0 until value.length()) {
                    if (i > 0) sb.append(',')
                    writeValue(sb, value.get(i))
                }
                sb.append(']')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeValue(sb, item)
                }
                sb.append(']')
            }
            is Array<*> -> {
                sb.append('[')
                for (i in value.indices) {
                    if (i > 0) sb.append(',')
                    writeValue(sb, value[i])
                }
                sb.append(']')
            }
            else -> throw IllegalArgumentException("Unsupported JSON value type: ${value::class.java.name}")
        }
    }

    private fun writeMap(sb: StringBuilder, map: Map<String, Any?>) {
        // RFC 8785 Section 3.2.3: sort keys by UTF-16 code unit order
        val sortedKeys = map.keys.sortedWith { a, b -> compareUtf16(a, b) }
        sb.append('{')
        var first = true
        for (k in sortedKeys) {
            val v = map[k]
            if (!first) sb.append(',')
            first = false
            writeEscapedString(sb, k)
            sb.append(':')
            writeValue(sb, v)
        }
        sb.append('}')
    }

    private fun compareUtf16(a: String, b: String): Int {
        val len = minOf(a.length, b.length)
        for (i in 0 until len) {
            val ca = a[i].code
            val cb = b[i].code
            if (ca != cb) return ca - cb
        }
        return a.length - b.length
    }

    private fun writeDouble(sb: StringBuilder, d: Double) {
        require(d.isFinite()) { "RFC 8785 forbids non-finite numbers: $d" }
        if (d == 0.0) {
            sb.append('0')
            return
        }
        if (abs(d) < 9.007199254740991E15 && d == truncate(d)) {
            sb.append(d.toLong().toString())
            return
        }
        // Standard ES6/JSON representation for non-integer finite numbers
        val raw = BigDecimal.valueOf(d).stripTrailingZeros().toPlainString()
        sb.append(raw)
    }

    private fun writeEscapedString(sb: StringBuilder, s: String) {
        sb.append('"')
        for (ch in s) {
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u%04x".format(ch.code))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }
}
