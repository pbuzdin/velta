import org.jetbrains.compose.desktop.application.dsl.TargetFormat
import java.util.Properties

plugins {
    alias(libs.plugins.kotlinMultiplatform)
    alias(libs.plugins.androidApplication)
    alias(libs.plugins.composeMultiplatform)
    alias(libs.plugins.composeCompiler)
    alias(libs.plugins.kotlinSerialization)
    alias(libs.plugins.baselineprofile)
}

// Release signing reads keystore.properties (gitignored) when present;
// without it, release APKs fall back to the debug key so they stay
// installable — the production keystore decision is tracked in P5.
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
val hasReleaseKeystore = keystoreProps.isNotEmpty()

// UnifiedPush VAPID public key. Same property/env as the Tauri Android
// shell so the two clients cannot drift. Override: -PveltaVapidKey=...
// or env VELTA_VAPID_KEY. Default is the upstream chatmail notifier key.
val veltaVapidKey = (project.findProperty("veltaVapidKey") as String?)
    ?.takeIf { it.isNotBlank() }
    ?: System.getenv("VELTA_VAPID_KEY")?.takeIf { it.isNotBlank() }
    ?: "BHNce1sXk99bpkFFYwiSR3Lp4n54PiS-Y0S9iX6R7va7sxQ5hE7ll6DMKlKs2tFT9POq92gLygezT7o0fkQU8NE"
fun quoted(s: String) = "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

kotlin {
    androidTarget()
    jvm("desktop")
    jvmToolchain(21)

    sourceSets {
        commonMain.dependencies {
            implementation(compose.runtime)
            implementation(compose.foundation)
            implementation(compose.material3)
            implementation(compose.ui)
            implementation(compose.components.resources)
            implementation(libs.kotlinx.coroutines.core)
            implementation(libs.kotlinx.serialization.json)
        }
        // Shared JVM layer: the JSON-RPC client + process transport are
        // identical on Android and desktop — this is the KMP boundary
        // (core bridge in jvmCommon, entry points + platform seam per target).
        val jvmCommon by creating {
            dependsOn(commonMain.get())
            dependencies {
                // Argon2id for the app-lock PIN wrap. AES-GCM stays on javax.crypto.
                implementation("org.bouncycastle:bcprov-jdk18on:1.79")
            }
        }
        androidMain.get().dependsOn(jvmCommon)
        androidMain.dependencies {
            implementation(libs.androidx.activity.compose)
            implementation(libs.androidx.browser)
            implementation(libs.unifiedpush.connector)
            implementation(libs.androidx.biometric)
            implementation(libs.androidx.fragment.ktx)
            implementation(libs.zxing.core)
            implementation(libs.camera.camera2)
            // WebRTC for 1:1 calls (same prebuilt deltachat-android ships;
            // Apache-2.0, maintained by the Conversations project).
            implementation("im.conversations.webrtc:webrtc-android:129.0.0")
            implementation(libs.camera.lifecycle)
            implementation(libs.camera.view)
        }
        val desktopMain by getting {
            dependsOn(jvmCommon)
            dependencies {
                implementation(compose.desktop.currentOs)
            }
        }
        val desktopTest by getting {
            dependencies {
                implementation(kotlin("test"))
                implementation(libs.zxing.core)
            }
        }
    }
}

android {
    namespace = "org.velta.kmp"
    compileSdk = libs.versions.compileSdk.get().toInt()

    defaultConfig {
        // org.velta.kmp stays side-by-side with the Tauri APK (org.velta).
        applicationId = "org.velta.kmp"
        minSdk = libs.versions.minSdk.get().toInt()
        targetSdk = libs.versions.targetSdk.get().toInt()
        // ONE clock for CI and local builds (#334): epoch minutes at build
        // time. The newest build always installs over any older one, from
        // either source — the old CI run-number scheme (~76) sat far below
        // local epoch-minute builds (~29.9M), so CI APKs were refused as
        // downgrades. Every build is a strict upgrade, which vivo's Super
        // Care gate expects from an unknown source. Int-safe until ~5960.
        versionCode = (System.currentTimeMillis() / 60_000L).toInt()
        versionName = "1.1.2-preview"
        buildConfigField("String", "VAPID_KEY", quoted(veltaVapidKey))
    }

    // The Rust core shim is ~26 MB per ABI. Splits give each device only its
    // own ABI; no universal APK (it carried both shims, ~70 MB, and nobody
    // installs it — #334). arm64-v8a only: every real phone is arm64, the
    // x86_64 split doubled the shim build and packaging for emulator use
    // alone (emulators can run arm64 images, or build locally).
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a")
            isUniversalApk = false
        }
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        // Shared debug key (committed, debug-only, password "android") so every
        // CI and local debug APK has the same signature and installs over the
        // previous one. Never use it for anything but test builds.
        getByName("debug") {
            storeFile = file("debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
        if (hasReleaseKeystore) {
            create("release") {
                storeFile = file(keystoreProps.getProperty("storeFile"))
                storePassword = keystoreProps.getProperty("storePassword")
                keyAlias = keystoreProps.getProperty("keyAlias")
                keyPassword = keystoreProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            if (hasReleaseKeystore) {
                signingConfig = signingConfigs.getByName("release")
            } else {
                signingConfig = signingConfigs.getByName("debug")
            }
        }
        // #507: macrobenchmark target — release-like (minified) but always
        // debug-signed so it installs next to dev builds.
        create("benchmark") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += listOf("release")
        }
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_21
        targetCompatibility = JavaVersion.VERSION_21
    }
}

compose.resources {
    publicResClass = true
    packageOfResClass = "org.velta.kmp.generated.resources"
}

// #507: compose compiler stability reports + metrics land in
// build/compose_reports and build/compose_metrics on every Kotlin compile
// (release compile = the truth for skipping). The stability config marks the
// lenient JSON wire types stable so bubbles carrying raw JsonElement fields
// can skip recomposition.
composeCompiler {
    reportsDestination = layout.buildDirectory.dir("compose_reports")
    metricsDestination = layout.buildDirectory.dir("compose_metrics")
    stabilityConfigurationFiles.add(layout.projectDirectory.file("compose_stability.conf"))
}

compose.desktop {
    application {
        mainClass = "org.velta.kmp.MainKt"
        nativeDistributions {
            targetFormats(TargetFormat.Deb, TargetFormat.Msi)
            packageName = "Velta"
            packageVersion = "1.1.2"
            // Sidecar for packaged previews. Compose copies common/, <os>/,
            // and <os>-<arch>/ (linux-x64, windows-x64, macos-arm64).
            // A file in this directory itself is ignored. CI copies
            // velta-rpc-server into the arch directory.
            appResourcesRootDir.set(project.layout.projectDirectory.dir("desktop-resources"))
        }
    }
}

// Full assertion messages in the console for failed desktopTest runs
// (kotlin.test's compact logger otherwise hides expected/actual).
tasks.withType<org.gradle.api.tasks.testing.AbstractTestTask>().configureEach {
    testLogging {
        exceptionFormat = org.gradle.api.tasks.testing.logging.TestExceptionFormat.FULL
    }
}

dependencies {
    add("testImplementation", "junit:junit:4.13.2")
    implementation(libs.androidx.profileinstaller)
    add("baselineProfile", project(":baselineprofile"))
}
