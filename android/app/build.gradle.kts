plugins {
    id("com.android.application")
}

android {
    namespace = "dev.sheyna.remote"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.sheyna.remote"
        minSdk = 24
        targetSdk = 36
        versionCode = 3
        versionName = "0.1.7"
    }

    val releaseKey = System.getenv("ANDROID_KEYSTORE_PATH")?.let { path ->
        signingConfigs.create("release") {
            storeFile = file(path)
            storePassword = requireNotNull(System.getenv("ANDROID_KEYSTORE_PASSWORD"))
            keyAlias = "sheyna"
            keyPassword = storePassword
        }
    }

    buildTypes {
        release {
            signingConfig = releaseKey
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.google.zxing:core:3.5.3")
}
