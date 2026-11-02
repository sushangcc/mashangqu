import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

/*
 * 版本号自动递增：用构建时间生成，格式 MMDDHHmm。
 * 例如 11021935 表示 11 月 2 日 19:35。
 *
 * 之前固定 versionCode = 1，无法从系统信息判断手机上的包
 * 是不是最新编译的那一个，排查问题时容易混淆。
 */
val buildStamp = SimpleDateFormat("MMddHHmm", Locale.US).format(Date())

android {
    namespace = "com.mashangqu.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.mashangqu.app"
        minSdk = 26          // Android 8.0+（小米全系满足）
        targetSdk = 34
        versionCode = buildStamp.toInt()
        versionName = "0.1." + buildStamp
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
    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
}
