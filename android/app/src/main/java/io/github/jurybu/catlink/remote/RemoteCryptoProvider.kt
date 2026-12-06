package io.github.jurybu.catlink.remote

import android.content.Context
import android.util.Base64
import com.limelight.nvstream.http.LimelightCryptoProvider
import io.github.jurybu.catlink.CatLinkDiagLogger
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import java.io.ByteArrayInputStream
import java.io.File
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Date
import java.util.Locale
import java.util.UUID

/**
 * Generates and persists a stable per-device RSA-2048 X.509 client identity for Moonlight/Apollo
 * pairing, plus stores paired host server certificates keyed by device_id.
 *
 * Uses Android's built-in JCA/Conscrypt provider for signing & X.509 conversion (zero reflection-based
 * BouncyCastleProvider setup) so R8 release minification can never strip runtime SPI mappings.
 */
class RemoteCryptoProvider(context: Context) : LimelightCryptoProvider {

    private val storageDir = File(context.applicationContext.filesDir, "catlink_remote_identity").apply {
        if (!exists()) mkdirs()
    }
    private val certFile = File(storageDir, "client_cert.der")
    private val keyFile = File(storageDir, "client_key.pkcs8")
    private val uniqueIdFile = File(storageDir, "client_unique_id.txt")
    private val serverCertsDir = File(storageDir, "hosts").apply {
        if (!exists()) mkdirs()
    }

    private val lock = Any()
    private var cachedCert: X509Certificate? = null
    private var cachedKey: PrivateKey? = null
    private var cachedPem: ByteArray? = null

    fun getClientUniqueId(): String {
        synchronized(lock) {
            if (uniqueIdFile.isFile) {
                val existing = uniqueIdFile.readText(Charsets.UTF_8).trim()
                if (existing.length in 16..32) return existing
            }
            val generated = UUID.randomUUID().toString().replace("-", "").take(16).lowercase(Locale.ROOT)
            uniqueIdFile.writeText(generated, Charsets.UTF_8)
            return generated
        }
    }

    fun loadPairedServerCert(deviceId: String): X509Certificate? {
        val safeName = sanitizeHostKey(deviceId)
        val f = File(serverCertsDir, "$safeName.der")
        if (!f.isFile) return null
        return try {
            val cf = CertificateFactory.getInstance("X.509")
            cf.generateCertificate(ByteArrayInputStream(f.readBytes())) as? X509Certificate
        } catch (_: Exception) {
            null
        }
    }

    fun savePairedServerCert(deviceId: String, cert: X509Certificate) {
        val safeName = sanitizeHostKey(deviceId)
        val f = File(serverCertsDir, "$safeName.der")
        try {
            f.writeBytes(cert.encoded)
        } catch (e: Exception) {
            CatLinkDiagLogger.log("WARN", "RemoteCrypto", "savePairedServerCert failed: ${e.message}")
        }
    }

    fun clearPairedServerCert(deviceId: String) {
        val safeName = sanitizeHostKey(deviceId)
        val f = File(serverCertsDir, "$safeName.der")
        if (f.exists()) f.delete()
    }

    private fun sanitizeHostKey(raw: String): String =
        raw.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "default_host" }

    private fun ensureIdentityLoaded() {
        synchronized(lock) {
            if (cachedCert != null && cachedKey != null && cachedPem != null) return
            if (certFile.isFile && keyFile.isFile) {
                try {
                    val cf = CertificateFactory.getInstance("X.509")
                    val cert = cf.generateCertificate(ByteArrayInputStream(certFile.readBytes())) as X509Certificate
                    cert.checkValidity()
                    val kf = KeyFactory.getInstance("RSA")
                    val key = kf.generatePrivate(PKCS8EncodedKeySpec(keyFile.readBytes()))
                    cachedCert = cert
                    cachedKey = key
                    cachedPem = encodeCertAsPem(cert)
                    return
                } catch (e: Exception) {
                    CatLinkDiagLogger.log("WARN", "RemoteCrypto", "Reloading identity failed or expired, regenerating: ${e.message}")
                }
            }
            generateNewIdentity()
        }
    }

    private fun generateNewIdentity() {
        val kpg = KeyPairGenerator.getInstance("RSA")
        kpg.initialize(2048, SecureRandom())
        val pair = kpg.generateKeyPair()

        val now = System.currentTimeMillis()
        val notBefore = Date(now - 86_400_000L)
        val notAfter = Date(now + 20L * 365L * 86_400_000L)
        val serial = BigInteger(64, SecureRandom()).abs().max(BigInteger.ONE)
        val subject = X500Name("CN=CatLink Android Remote")

        val builder = JcaX509v3CertificateBuilder(
            subject,
            serial,
            notBefore,
            notAfter,
            subject,
            pair.public,
        )
        // Use platform default JCA provider (Conscrypt on Android API 26+) to avoid R8 stripping BC SPI
        val signer = JcaContentSignerBuilder("SHA256withRSA").build(pair.private)
        val cert = JcaX509CertificateConverter().getCertificate(builder.build(signer))

        certFile.writeBytes(cert.encoded)
        keyFile.writeBytes(pair.private.encoded)
        cachedCert = cert
        cachedKey = pair.private
        cachedPem = encodeCertAsPem(cert)
        CatLinkDiagLogger.log("INFO", "RemoteCrypto", "Generated persistent 20-year RSA-2048 remote identity")
    }

    private fun encodeCertAsPem(cert: X509Certificate): ByteArray {
        val b64 = Base64.encodeToString(cert.encoded, Base64.NO_WRAP)
        val sb = StringBuilder()
        sb.append("-----BEGIN CERTIFICATE-----\n")
        var idx = 0
        while (idx < b64.length) {
            val end = minOf(idx + 64, b64.length)
            sb.append(b64, idx, end).append('\n')
            idx = end
        }
        sb.append("-----END CERTIFICATE-----\n")
        return sb.toString().toByteArray(Charsets.UTF_8)
    }

    override fun getClientCertificate(): X509Certificate {
        ensureIdentityLoaded()
        return cachedCert!!
    }

    override fun getClientPrivateKey(): PrivateKey {
        ensureIdentityLoaded()
        return cachedKey!!
    }

    override fun getPemEncodedClientCertificate(): ByteArray {
        ensureIdentityLoaded()
        return cachedPem!!
    }

    override fun encodeBase64String(data: ByteArray): String =
        Base64.encodeToString(data, Base64.NO_WRAP)
}
