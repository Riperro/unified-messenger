// SPDX-License-Identifier: AGPL-3.0-or-later
// The Android app: a small shell that runs the same app core as the desktop
// (with Node from nodejs-mobile) and shows the same screens in a WebView.
// scripts/prepare-android.sh fills in the core, the WhatsApp/Google Messages
// helper and libnode before Gradle runs.
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val pkg = groovy.json.JsonSlurper().parse(file("../../app/package.json")) as Map<*, *>
val appVersion = pkg["version"] as String
val parts = appVersion.split(".").map { it.toIntOrNull() ?: 0 }
val code = parts[0] * 10000 + parts[1] * 100 + parts[2]

android {
    namespace = "com.unifiedmessenger.app"
    compileSdk = 35
    defaultConfig {
        applicationId = "com.unifiedmessenger.app"
        minSdk = 26
        targetSdk = 35
        versionCode = code
        versionName = appVersion
        ndk { abiFilters += listOf("arm64-v8a") }
        externalNativeBuild { cmake { cppFlags += "-std=c++17" } }
    }
    // Signing: CI passes a keystore so each version installs over the last one.
    val ks = System.getenv("UM_KEYSTORE")
    signingConfigs {
        create("release") {
            if (ks != null && file(ks).exists()) {
                storeFile = file(ks)
                storePassword = System.getenv("UM_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("UM_KEY_ALIAS") ?: "um"
                keyPassword = System.getenv("UM_KEY_PASSWORD") ?: System.getenv("UM_KEYSTORE_PASSWORD")
            }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (ks != null) signingConfigs.getByName("release") else signingConfigs.getByName("debug")
        }
    }
    externalNativeBuild { cmake { path = file("src/main/cpp/CMakeLists.txt") } }
    sourceSets["main"].jniLibs.srcDirs("libnode/bin", "src/main/jniLibs")
    packaging {
        jniLibs {
            useLegacyPackaging = true // the helper must be a real file so it can run
            pickFirsts += "**/libnode.so"
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures { buildConfig = true }
    androidResources { noCompress += listOf("zip") }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.webkit:webkit:1.12.1")
}
