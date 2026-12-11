package dev.jeanribeiro.screeninvite;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Base64;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

final class RoomCipher {
    private static final SecureRandom RANDOM = new SecureRandom();
    private final byte[] aad;
    private final SecretKeySpec key;
    private long sent;
    private long received;

    record Invitation(String room, String token, String invite, String key) {
        String link(String origin) {
            return origin + "/#/invite/" + room + "/" + invite + "/" + key;
        }
    }

    static Invitation invite() throws GeneralSecurityException {
        String token = randomToken();
        byte[] room = MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.UTF_8));
        return new Invitation(encode(room), token, randomToken(), randomToken());
    }

    RoomCipher(Invitation invitation) {
        aad = invitation.room().getBytes(StandardCharsets.UTF_8);
        key = new SecretKeySpec(Base64.getUrlDecoder().decode(invitation.key()), "AES");
    }

    String seal(String json) throws GeneralSecurityException {
        byte[] nonce = ByteBuffer.allocate(12).putInt(1).putLong(sent + 1).array();
        byte[] encrypted = cipher(Cipher.ENCRYPT_MODE, nonce).doFinal(json.getBytes(StandardCharsets.UTF_8));
        sent++;
        return encode(ByteBuffer.allocate(nonce.length + encrypted.length).put(nonce).put(encrypted).array());
    }

    String open(String box) throws GeneralSecurityException {
        if (!box.matches("[A-Za-z0-9_-]{38,98304}")) throw new GeneralSecurityException("Malformed signaling packet");
        byte[] packet = Base64.getUrlDecoder().decode(box);
        ByteBuffer buffer = ByteBuffer.wrap(packet);
        if (buffer.getInt() != 2 || buffer.getLong() != received + 1) {
            throw new GeneralSecurityException("Unexpected signaling packet");
        }
        byte[] nonce = Arrays.copyOf(packet, 12);
        byte[] plaintext = cipher(Cipher.DECRYPT_MODE, nonce).doFinal(packet, nonce.length, packet.length - nonce.length);
        received++;
        return new String(plaintext, StandardCharsets.UTF_8);
    }

    private Cipher cipher(int mode, byte[] nonce) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(mode, key, new GCMParameterSpec(128, nonce));
        cipher.updateAAD(aad);
        return cipher;
    }

    private static String randomToken() {
        byte[] data = new byte[32];
        RANDOM.nextBytes(data);
        return encode(data);
    }

    private static String encode(byte[] data) {
        return Base64.getUrlEncoder().withoutPadding().encodeToString(data);
    }
}
