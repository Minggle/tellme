import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val buildDateStr: String = LocalDateTime.now().format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm"))

android {
    namespace = "com.minggle.tellme"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.minggle.tellme"
        minSdk = 26
        targetSdk = 35
        versionCode = 16
        versionName = "0.0.16"
        buildConfigField("String", "BUILD_DATE", "\"$buildDateStr\"")
    }

    buildFeatures {
        buildConfig = true
    }

    signingConfigs {
        getByName("debug") {
            val envKeystore = System.getenv("TELLME_DEBUG_KEYSTORE")?.trim().orEmpty()
            val candidate = if (envKeystore.isNotEmpty()) {
                file(envKeystore)
            } else {
                file("${System.getProperty("user.home")}/.android/debug.keystore")
            }
            if (candidate.exists()) {
                storeFile = candidate
                storePassword = System.getenv("TELLME_KEYSTORE_PASSWORD") ?: "android"
                keyAlias = System.getenv("TELLME_KEY_ALIAS") ?: "androiddebugkey"
                keyPassword = System.getenv("TELLME_KEY_PASSWORD") ?: "android"
            }
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
