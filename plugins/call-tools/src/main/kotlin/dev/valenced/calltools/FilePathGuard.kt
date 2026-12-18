package dev.valenced.calltools

import java.io.File

/**
 * Rejects paths outside the root and rejects symlink/path aliases, including links that
 * resolve to another location *inside* the same root. This matters before recursive
 * deletion, recovery scans, and archive creation: canonical-prefix checks alone would
 * otherwise allow a link to another session in the same plugin directory.
 *
 * The generated Call Tools paths never need `.` or `..` components. Rejecting them
 * keeps this guard compatible with the project's Android minSdk without relying on
 * java.nio.file.Files (API 26) or Android-only Os.lstat in the JVM smoke tests.
 */
internal fun requireChildPath(file: File, root: File) {
    fun canonicalWithoutAliases(candidate: File): File {
        val absolute = candidate.absoluteFile
        val rawPath = absolute.path
        val components = rawPath.split(File.separatorChar)
        require(components.none { it == "." || it == ".." }) {
            "Dot-segment path components are not allowed in plugin storage."
        }
        val canonical = absolute.canonicalFile
        require(rawPath == canonical.path) {
            "Symbolic links and aliased paths are not allowed in plugin storage."
        }
        return canonical
    }

    val canonicalRoot = canonicalWithoutAliases(root)
    val canonicalFile = canonicalWithoutAliases(file)
    var current: File? = canonicalFile
    while (current != null && current != canonicalRoot) current = current.parentFile
    require(current == canonicalRoot) {
        "File path escapes the plugin-owned storage directory."
    }
}
