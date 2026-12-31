package cha7.app

import android.util.Base64
import java.math.BigInteger
import java.security.GeneralSecurityException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * This phone's key for pushes that come over its own line (Line.kt), and how one is opened (RFC 8291, the other half of
 * worker/src/webpush.ts). The library's own keys can't be used: its storage only takes those of its registrations.
 */
class PushKey private constructor(private val own: ECPrivateKey, private val point: ByteArray, private val secret: ByteArray) {
    /** For the server. */
    val p256dh get() = text(point)
    val auth get() = text(secret)

    /** To keep it: [read] takes it back. */
    fun write() = listOf(own.encoded, point, secret).joinToString(".", transform = ::text)

    /** What the push says. Throws if it wasn't made for this key. */
    @Throws(GeneralSecurityException::class)
    fun open(push: ByteArray): ByteArray {
        // salt, record size, length of the sender's key, the sender's key, the one record
        if (push.size < HEAD + TAG + 1 || push[SALT + 4].toInt() != POINT) throw GeneralSecurityException("not a push")
        val salt = push.copyOfRange(0, SALT)
        val sender = push.copyOfRange(SALT + 5, HEAD)
        val agreed = KeyAgreement.getInstance("ECDH").run {
            init(own)
            doPhase(publicKey(sender), true)
            generateSecret()
        }
        val ikm = hmac(hmac(secret, agreed), "WebPush: info\u0000".toByteArray() + point + sender + ONE)
        val prk = hmac(salt, ikm)
        val key = hmac(prk, "Content-Encoding: aes128gcm\u0000".toByteArray() + ONE).copyOf(16)
        val nonce = hmac(prk, "Content-Encoding: nonce\u0000".toByteArray() + ONE).copyOf(12)
        val plain = Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG * 8, nonce))
            doFinal(push, HEAD, push.size - HEAD)
        }
        // After the text: a 2 (the last record), then any number of zeros
        val end = plain.indexOfLast { it.toInt() != 0 }
        if (end < 0 || plain[end].toInt() != 2) throw GeneralSecurityException("no end")
        return plain.copyOf(end)
    }

    private fun publicKey(point: ByteArray) = KeyFactory.getInstance("EC").generatePublic(
        ECPublicKeySpec(ECPoint(BigInteger(1, point.copyOfRange(1, 33)), BigInteger(1, point.copyOfRange(33, POINT))), own.params),
    )

    companion object {
        private const val SALT = 16
        private const val POINT = 65
        private const val HEAD = SALT + 5 + POINT
        private const val TAG = 16
        private val ONE = byteArrayOf(1)

        private fun text(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

        private fun hmac(key: ByteArray, data: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            doFinal(data)
        }

        /** 32 bytes, whatever the number is. */
        private fun BigInteger.fixed(): ByteArray {
            val bytes = toByteArray()
            return ByteArray(maxOf(0, 32 - bytes.size)) + bytes.copyOfRange(maxOf(0, bytes.size - 32), bytes.size)
        }

        fun make(): PushKey {
            val pair = KeyPairGenerator.getInstance("EC").run {
                initialize(ECGenParameterSpec("secp256r1"))
                generateKeyPair()
            }
            val at = (pair.public as ECPublicKey).w
            val secret = ByteArray(16).also(SecureRandom()::nextBytes)
            return PushKey(pair.private as ECPrivateKey, byteArrayOf(4) + at.affineX.fixed() + at.affineY.fixed(), secret)
        }

        fun read(kept: String): PushKey? = try {
            val (own, point, secret) = kept.split('.').map { Base64.decode(it, Base64.URL_SAFE) }
            PushKey(KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(own)) as ECPrivateKey, point, secret)
        } catch (_: GeneralSecurityException) {
            null
        } catch (_: RuntimeException) {
            // Not what [write] wrote
            null
        }
    }
}
