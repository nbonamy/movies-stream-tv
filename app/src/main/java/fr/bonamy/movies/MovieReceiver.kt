package fr.bonamy.movies

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.callbackFlow
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

internal class MovieReceiver(context: Context) {
    private val nsd = context.getSystemService(NsdManager::class.java)

    fun discover() = callbackFlow {
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(type: String) = Unit
            override fun onDiscoveryStopped(type: String) = Unit
            override fun onStartDiscoveryFailed(type: String, code: Int) {
                close(IllegalStateException("Receiver discovery failed"))
            }
            override fun onStopDiscoveryFailed(type: String, code: Int) = Unit
            override fun onServiceFound(service: NsdServiceInfo) { trySend(service to true) }
            override fun onServiceLost(service: NsdServiceInfo) { trySend(service to false) }
        }
        nsd.discoverServices("_movies-save._tcp.", NsdManager.PROTOCOL_DNS_SD, listener)
        awaitClose { runCatching { nsd.stopServiceDiscovery(listener) } }
    }

    @Suppress("DEPRECATION")
    suspend fun resolve(service: NsdServiceInfo): NsdServiceInfo =
        kotlinx.coroutines.suspendCancellableCoroutine { continuation ->
            nsd.resolveService(service, object : NsdManager.ResolveListener {
                override fun onResolveFailed(info: NsdServiceInfo, code: Int) {
                    continuation.resumeWith(Result.failure(IllegalStateException("Receiver unavailable")))
                }
                override fun onServiceResolved(info: NsdServiceInfo) {
                    continuation.resumeWith(Result.success(info))
                }
            })
        }

    @Suppress("DEPRECATION")
    class Connection(service: NsdServiceInfo) {
        private val fingerprint = service.attributes["fingerprint"]?.toString(Charsets.UTF_8).orEmpty()
        private val base = HttpUrl.Builder().scheme("https").host(service.host.hostAddress!!)
            .port(service.port).build()
        private val client: OkHttpClient

        init {
            require(fingerprint.matches(Regex("[0-9a-f]{64}"))) { "Receiver identity is missing" }
            val trust = object : X509TrustManager {
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                    throw CertificateException("Unexpected client certificate")
                }
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    val cert = chain.firstOrNull() ?: throw CertificateException("Missing receiver certificate")
                    cert.checkValidity()
                    val hash = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
                        .joinToString("") { "%02x".format(it) }
                    if (hash != fingerprint) throw CertificateException("Receiver identity changed")
                }
            }
            val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
            client = OkHttpClient.Builder().sslSocketFactory(tls.socketFactory, trust)
                .hostnameVerifier { _, _ -> true } // Match the certificate advertised by the selected LAN service.
                .followRedirects(false).followSslRedirects(false)
                .callTimeout(15, java.util.concurrent.TimeUnit.SECONDS).build()
        }

        fun submit(job: JSONObject): String = call("/jobs", job).getString("id")
        fun status(id: String): String = call("/jobs/$id").getString("status")

        private fun call(path: String, job: JSONObject? = null): JSONObject {
            val request = Request.Builder().url(base.newBuilder().encodedPath(path).build())
            if (job != null) request.post(job.toString().toRequestBody("application/json".toMediaType()))
            return client.newCall(request.build()).execute().use { response ->
                val body = JSONObject(response.body?.string().orEmpty())
                check(response.isSuccessful) { body.optString("error", "Receiver rejected the request") }
                body
            }
        }
    }
}
