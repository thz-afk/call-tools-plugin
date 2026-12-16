package dev.valenced.calltools

import java.io.File

/**
 * Rejects paths that do not resolve to the root directory or one of its descendants.
 * Canonical parent traversal resolves `..` and existing symlinks; it deliberately
 * avoids unsafe string-prefix checks such as `/data/plugin-evil` matching `/data/plugin`.
 */
internal fun requireChildPath(file: File, root: File) {
    val canonicalRoot = root.canonicalFile
    var current: File? = file.canonicalFile
    while (current != null && current != canonicalRoot) current = current.parentFile
    require(current == canonicalRoot) { "File path escapes the plugin-owned storage directory." }
}
