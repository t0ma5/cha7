import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
}

val signing = rootProject.file("keystore.properties").takeIf { it.exists() }?.let { file ->
    Properties().apply { file.inputStream().use { load(it) } }
}

android {
    namespace = "cha7.app"
    compileSdk { version = release(37) { minorApiLevel = 1 } }

    defaultConfig {
        applicationId = "cha7.app"
        minSdk = 30
        targetSdk = 37
        // Goes up with every build on GitHub, so each one installs over the one before
        versionCode = providers.environmentVariable("GITHUB_RUN_NUMBER").orNull?.toInt() ?: 1
        versionName = "0.2.$versionCode"
    }

    signingConfigs {
        if (signing != null) {
            create("release") {
                storeFile = rootProject.file(signing.getProperty("storeFile"))
                storePassword = signing.getProperty("storePassword")
                keyAlias = signing.getProperty("keyAlias")
                keyPassword = signing.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            // A test version has no newer one. (The emulator test gives an address of its own.)
            buildConfigField("String", "UPDATES", "\"${providers.gradleProperty("updates").getOrElse("")}\"")
        }
        release {
            buildConfigField("String", "UPDATES", "\"https://api.github.com/repos/t0ma5/cha7/releases?per_page=20\"")
            // Off until the push library has been tried on a phone: it finds parts of itself by name
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation(libs.androidx.activity)
    implementation(libs.androidx.core)
    implementation(libs.androidx.webkit)
    implementation(libs.okhttp)
    implementation(libs.unifiedpush.connector)
    implementation(libs.unifiedpush.fcm)
}
