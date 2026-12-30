// SPDX-License-Identifier: AGPL-3.0-or-later
package com.unifiedmessenger.app

import android.content.Context
import java.io.File
import java.util.zip.ZipInputStream

/**
 * Unpacks the app core (shipped in the APK as assets/nodejs-project.zip) to a
 * folder Node can read, once for each installed version of the app.
 */
object Assets {
    fun extract(ctx: Context): File {
        val dir = File(ctx.filesDir, "nodejs-project")
        val stamp = File(ctx.filesDir, "nodejs-project.version")
        val version = ctx.packageManager.getPackageInfo(ctx.packageName, 0).lastUpdateTime.toString()
        if (dir.isDirectory && stamp.exists() && stamp.readText() == version) return dir
        dir.deleteRecursively()
        val root = dir.canonicalPath + File.separator
        ZipInputStream(ctx.assets.open("nodejs-project.zip").buffered()).use { zip ->
            while (true) {
                val e = zip.nextEntry ?: break
                val out = File(dir, e.name)
                if (!out.canonicalPath.startsWith(root)) continue
                if (e.isDirectory) out.mkdirs()
                else {
                    out.parentFile?.mkdirs()
                    out.outputStream().use { zip.copyTo(it) }
                }
            }
        }
        stamp.writeText(version)
        return dir
    }
}
