import java.security.MessageDigest

plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
    id("com.google.devtools.ksp")
}

android {
    namespace = "com.sih26223.sensing"
    compileSdk = 34

    defaultConfig {
        minSdk = 26 // Android 8.0
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        consumerProguardFiles("consumer-rules.pro")

        val gatewayBaseUrl = (project.findProperty("GATEWAY_BASE_URL") as String?)
            ?: System.getenv("GATEWAY_BASE_URL")
            ?: "https://sih26223-gateway.onrender.com"
        buildConfigField("String", "GATEWAY_BASE_URL", "\"$gatewayBaseUrl\"")
    }

    buildFeatures {
        buildConfig = true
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
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    implementation("org.bouncycastle:bcprov-jdk18on:1.80")
    implementation("androidx.room:room-runtime:2.6.1")
    implementation("androidx.room:room-ktx:2.6.1")
    ksp("androidx.room:room-compiler:2.6.1")
    implementation("net.zetetic:sqlcipher-android:4.6.1")
    implementation("androidx.sqlite:sqlite-ktx:2.4.0")
    implementation("com.google.android.gms:play-services-location:21.3.0")
    implementation("com.google.android.gms:play-services-nearby:19.0.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
    implementation("org.tensorflow:tensorflow-lite:2.17.0")
    implementation("org.tensorflow:tensorflow-lite-support:0.4.4") {
        exclude(group = "org.tensorflow", module = "tensorflow-lite-api")
        exclude(group = "org.tensorflow", module = "tensorflow-lite")
    }
    // Optional ONNX path:
    // implementation("com.microsoft.onnxruntime:onnxruntime-android:1.17.0")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.8.1")
}

// Fail the Android build if model_manifest.json is missing, references missing .tflite files, or has SHA-256 mismatch
tasks.register("verifyModelManifest") {
    doLast {
        val assetsDir = file("src/main/assets")
        val manifestFile = file("src/main/assets/models/model_manifest.json")
        if (!manifestFile.exists()) {
            throw GradleException("Missing model_manifest.json at ${manifestFile.absolutePath}")
        }
        val parsed = groovy.json.JsonSlurper().parseText(manifestFile.readText(Charsets.UTF_8)) as Map<*, *>
        val models = parsed["models"] as? List<*> ?: throw GradleException("model_manifest.json missing 'models' array")
        if (models.isEmpty()) {
            throw GradleException("model_manifest.json contains no models")
        }
        val digest = MessageDigest.getInstance("SHA-256")
        models.forEach { entry ->
            val m = entry as Map<*, *>
            val relPath = m["file"]?.toString() ?: throw GradleException("Model entry missing 'file'")
            val expectedSha = m["sha256"]?.toString() ?: throw GradleException("Model entry $relPath missing 'sha256'")
            val modelFile = file("${assetsDir.absolutePath}/$relPath")
            if (!modelFile.exists() || modelFile.length() == 0L) {
                throw GradleException("Missing or empty TFLite model referenced in manifest: ${modelFile.absolutePath}")
            }
            val actualSha = digest.digest(modelFile.readBytes()).joinToString("") { b -> "%02x".format(b) }
            if (!actualSha.equals(expectedSha, ignoreCase = true)) {
                throw GradleException("SHA-256 mismatch for $relPath: expected $expectedSha, got $actualSha")
            }
        }
        println("Verified ${models.size} TFLite model(s) in model_manifest.json.")
    }
}

tasks.named("preBuild").configure {
    dependsOn("verifyModelManifest")
}
