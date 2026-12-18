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
        val components = absolute.path.split(File.separatorChar)
        require(components.none { it == "." || it == ".." }) {
            "Dot-segment path components are not allowed in plugin storage."
        }
        return absolute.canonicalFile
    }

    val canonicalRoot = canonicalWithoutAliases(root)
    val canonicalFile = canonicalWithoutAliases(file)
    var current: File? = canonicalFile
    while (current != null && current != canonicalRoot) current = current.parentFile
    require(current == canonicalRoot) {
        "File path escapes the plugin-owned storage directory."
    }
    if (canonicalFile == canonicalRoot) return

    // Reject symlink/alias components below the root. Ancestors of the root are
    // app-chosen trusted storage and may differ in spelling only (for example
    // Windows 8.3 short names under the JVM smoke-test temp directory), so the
    // alias check compares the part of the path below the root.
    val rootAbsolutePath = root.absoluteFile.path
    val fileAbsolutePath = file.absoluteFile.path
    require(fileAbsolutePath.startsWith(rootAbsolutePath + File.separatorChar)) {
        "File path escapes the plugin-owned storage directory."
    }
    val relativeRaw = fileAbsolutePath.removePrefix(rootAbsolutePath)
    val relativeCanonical = canonicalFile.path.removePrefix(canonicalRoot.path)
    require(relativeRaw == relativeCanonical) {
        "Symbolic links and aliased paths are not allowed in plugin storage."
    }
}
