package com.pocketfamily.nativecall

import java.net.URI
import java.util.Collections
import java.util.Locale
import java.util.regex.Pattern

/** ICE servers from the authenticated WHIP/WHEP Link header, without external defaults. */
class IceServerHints private constructor() {
    class Hint internal constructor(
        @JvmField val uri: String,
        @JvmField val username: String?,
        @JvmField val credential: String?,
    )

    companion object {
        private val link = Pattern.compile("""\s*<([^<>]+)>\s*(.*)""")
        private val attribute = Pattern.compile(
            """;\s*([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))""",
        )
        private val unescape = Pattern.compile("""\\(.)""")

        @JvmStatic
        fun parse(headers: List<String?>?): List<Hint> {
            if (headers.isNullOrEmpty()) return emptyList()
            val result = ArrayList<Hint>()
            for ((index, header) in headers.withIndex()) {
                if (index >= 16 || result.size >= 8) break
                if (header == null || header.length > 8192) continue
                for (entry in links(header)) {
                    if (result.size >= 8) break
                    parseEntry(entry)?.let(result::add)
                }
            }
            return Collections.unmodifiableList(result)
        }

        private fun links(header: String): List<String> {
            val entries = ArrayList<String>()
            var start = 0
            var quote = false
            var angle = false
            var escape = false
            for ((index, ch) in header.withIndex()) {
                if (escape) {
                    escape = false
                    continue
                }
                if (quote && ch == '\\') {
                    escape = true
                    continue
                }
                if (ch == '"' && !angle) quote = !quote
                if (quote) continue
                when (ch) {
                    '<' -> angle = true
                    '>' -> angle = false
                    ',' -> if (!angle) {
                        entries.add(header.substring(start, index))
                        start = index + 1
                    }
                }
            }
            if (!quote && !angle) entries.add(header.substring(start))
            return entries
        }

        private fun parseEntry(value: String): Hint? {
            val head = link.matcher(value)
            if (!head.matches()) return null
            val uri = try {
                URI.create(head.group(1))
            } catch (_: IllegalArgumentException) {
                return null
            }
            if (uri.rawFragment != null || !uri.isOpaque) return null
            val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
            val turn = scheme == "turn" || scheme == "turns"
            if (!turn && scheme != "stun" && scheme != "stuns") return null
            val host = uri.rawSchemeSpecificPart
            if (host.isEmpty() || host.length > 768 || '@' in host || '/' in host || '%' in host) return null

            var rel: String? = null
            var username: String? = null
            var credential: String? = null
            var type: String? = null
            val attributes = attribute.matcher(head.group(2))
            while (attributes.find()) {
                val key = attributes.group(1).lowercase(Locale.ROOT)
                val quoted = attributes.group(2)
                val valueField = if (quoted == null) attributes.group(3) else unescape.matcher(quoted).replaceAll("\$1")
                if (valueField.length > 1024 || '\r' in valueField || '\n' in valueField) return null
                when (key) {
                    "rel" -> rel = valueField
                    "username" -> username = valueField
                    "credential" -> credential = valueField
                    "credential-type" -> type = valueField
                }
            }
            if (!"ice-server".equals(rel, ignoreCase = true)) return null
            if (turn && (username == null || credential == null ||
                        type != null && !"password".equals(type, ignoreCase = true))
            ) return null
            return Hint(uri.toASCIIString(), if (turn) username else null, if (turn) credential else null)
        }
    }
}
