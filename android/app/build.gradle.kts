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
        versionCode = 2
        versionName = "0.1.6"
    }

    buildTypes {
        release {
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
