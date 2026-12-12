import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "io.github.jurybu.catlink"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.jurybu.catlink"
        minSdk = 26
        targetSdk = 35
        versionCode = 34
        versionName = "0.5.13"

        ndk {
            abiFilters += "arm64-v8a"
        }

        androidResources {
            localeFilters += listOf("zh", "en")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    val moonlightJavaDir = file("src/moonlight/java")
    val moonlightAndroidMk = file("src/moonlight/jni/Android.mk")

    sourceSets {
        getByName("main") {
            if (moonlightJavaDir.isDirectory) {
                java.srcDir(moonlightJavaDir)
            }
        }
    }

    if (moonlightAndroidMk.isFile) {
        externalNativeBuild {
            ndkBuild {
                path = moonlightAndroidMk
            }
        }
    }

    val keystorePath = System.getenv("KEYSTORE_PATH")?.trim().orEmpty()
    val keystorePassword = System.getenv("KEYSTORE_PASSWORD")?.trim().orEmpty()
    val keyAliasEnv = System.getenv("KEY_ALIAS")?.trim().orEmpty()
    val keyPasswordEnv = System.getenv("KEY_PASSWORD")?.trim().orEmpty()
    val hasReleaseSigning = keystorePath.isNotEmpty() &&
        keystorePassword.isNotEmpty() &&
        keyAliasEnv.isNotEmpty() &&
        keyPasswordEnv.isNotEmpty() &&
        File(keystorePath).isFile

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = File(keystorePath)
                storePassword = keystorePassword
                keyAlias = keyAliasEnv
                keyPassword = keyPasswordEnv
                enableV1Signing = true
                enableV2Signing = true
                enableV3Signing = true
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            isShrinkResources = false
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            signingConfig = if (hasReleaseSigning) {
                signingConfigs.getByName("release")
            } else {
                signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        resources {
            excludes += listOf(
                "/META-INF/{AL2.0,LGPL2.1}",
                "/META-INF/*.md",
                "/META-INF/versions/9/OSGI-INF/MANIFEST.MF",
                "DebugProbesKt.bin"
            )
        }
    }

    testOptions {
        unitTests.isReturnDefaultValues = true
    }
}

dependencies {
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.bouncycastle:bcprov-jdk18on:1.80")
    implementation("org.bouncycastle:bcutil-jdk18on:1.80")
    implementation("org.bouncycastle:bcpkix-jdk18on:1.80")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}

configurations.all {
    resolutionStrategy.eachDependency {
        if (
            requested.group == "org.bouncycastle" &&
            (requested.name == "bcprov-jdk18on" ||
                requested.name == "bcutil-jdk18on" ||
                requested.name == "bcpkix-jdk18on")
        ) {
            useVersion("1.80")
            because("Pin BouncyCastle 1.80 to avoid dynamic range metadata lookups on Maven Central (429)")
        }
    }
}
